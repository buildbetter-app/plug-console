# Plug access before and after the scope cutover

The browser consumes typed nodes, edge resources and ontology declarations at `GET /api/graph`. A view that selects a scope receives the node's `@id`. The adapter translates that identity at Plug's read boundary. The UI graph and compiler use the same shape across the cutover.

## Current legacy contract

The current server names a project with a string and can publish a `defaultProject` in `server.hello`. The legacy adapter keeps those names as internal lookup keys while polling. It discovers candidates using Plug's default, ontology overlays and configured Paseo workspace discovery. Budgeted probes and cached discovery results limit RPC traffic.

| Domain identifier or fact | Legacy projection |
| --- | --- |
| Record ID | `plug://legacy/<record-id>` for a stored ID, e.g. `plug://legacy/i-1`. The project name does not enter the record URI. |
| Project ID | `plug://legacy/project/<digest>`, where `digest` is the first 24 hexadecimal characters of SHA-256 over the legacy name's UTF-8 bytes. This provides stable references for one legacy name. A rename needs an explicit correspondence because the legacy server supplies no immutable project ID. |
| Home scope | One `pl:Project` node per discovered project and a derived `scope` edge from each member, with `pl:properties: {"home":true}` and `pl:source: "legacy.project"`. |
| Link properties | Public edges carry their endpoints, kind, relation and approved membership facts. Scope links can include a boolean home or archived flag. Compatibility snapshot links carry the kind and target. |
| Blockers | Stored links retain their observed relation. Each visible effective dependency from `bead.blocked` becomes a separate derived edge, from blocker to blocked record. The reverse lookup for Holding up uses effective edges. |
| Ontology and freshness | Per-scope ontology declarations travel with the graph. Adapter-provided read-model field declarations carry their own provenance. The graph envelope carries snapshot version, Plug incarnation and revision, plus last-check and last-good status. |

The console chooses its adapter when it connects. The shared poller calls through that adapter for scope decisions, and snapshot publication uses it to project the domain graph.

| Adapter method | Responsibility |
| --- | --- |
| `scoped_params(method, params, scope)` | Prepare one read request. The legacy adapter applies `_meta.project` and supplies the legacy method-level `project` on `presence.list`. |
| `default_scope(hello)` | Decode the default into the poller's internal scope key. |
| `record_scope(raw, scope)` | Resolve a returned record's membership for the compatibility snapshot. |
| `discover_scopes(store)` | Run one discovery sweep, update known and negative scope keys, and request refresh. The shared scheduling loop handles the interval, running flag, cooldown and persistence. |
| `keep_empty_scope(scope, hello)` | Protect an authoritative empty scope from retirement. In legacy mode this keeps the default project after repeated empty reads. A typed adapter can preserve every listed scope. |
| `project_domain_graph(snapshot)` | Project the normalized snapshot and its ontology into the JSON-LD document consumed by the compiler. |

`record_core(raw, scope)` captures native name, optional slug, ID, parent and scope before normalization. `graph_item` and `graph_project` build the public projections from the normalized record and source declarations. `export_fields` applies the startup type/field policy. `export_policy_id` identifies that policy for restoration, and `redact_snapshot` reapplies the public projection to cached compatibility data.

For a stored record with a usable scope and record ID, `read_command(scope, record_id)` supplies `pl:readCommand`. The legacy form is `["plug","--project","<legacy scope>","--json","get","<record ID>"]`. The browser can quote the arguments for copying. Synthetic resources and unusable selectors omit the command. The typed adapter supplies its read command using the typed selector and immutable record ID.

The issue detail endpoint has a canonical scope form and a compatibility form. Use `/api/issue?scope=<opaque-scope-@id>&id=<opaque-record-@id>` for graph links. The legacy `project=<internal-scope-key>&id=<raw-record-id>` form remains for compatibility. Supplying both selectors returns a 400 response. The adapter's `scope_uri(scope)` and `record_uri(raw, scope)` methods produce and resolve the canonical form.

The shared `rpc` transport enforces `READ_METHODS` and serializes requests. The poller, history backfill and detail reader use the existing budgets, timeouts and cooldown. Rendering a new view or saving UI JSON-LD reads the console's published graph.

## Snapshot publication and restart

The compatibility snapshot and domain graph share a publication. An updated record can change effective blockers in another scope. When the global revision changes, the poller collects current-only `bead.blocked` across known scopes, then requests historical record pages at that pin. Every page, including an empty page, must confirm the same incarnation and revision. A change during the blocker sweep can require a retry. Once all blockers agree, historical record reads can finish at that revision even if the global head advances. An incomplete cohort serves the previous image with its own revision and stale freshness.

The server projects and compresses the next snapshot and graph outside the reader lock. One swap publishes both images and their revision. A failed projection keeps the previous pair available. Changes received during a build stay pending for the next one.

The state directory keeps the compatibility `last-snapshot.json` and a `projection-<sha256>.json` sidecar for its approved graph inputs. The digest is over the exact snapshot bytes. The sidecar is written first, then the compatibility snapshot is atomically replaced. On startup, policy fingerprint, snapshot digest, incarnation and version must agree to reuse the cached projection. A missing or incompatible sidecar falls back to a redacted compatibility snapshot until a healthy refresh.

Explicit `legacy` mode can immediately serve a saved healthy anonymous legacy board while the first hello waits. The saved endpoint and contract generation must match, the configured URL must use a literal loopback address and the standard `/rpc/v1` path, and startup must have no bearer credential configured. The snapshot, graph and status report stale data with the previous last-good timestamp. Health remains down and point reads wait for a live publication. A connection refusal, timeout or disconnect before HTTP response headers keeps the board available as stale. An HTTP or JSON-RPC error or incomplete response body withdraws it. A scope contract mismatch or admission denial also retires the saved publication on disk. HTTP 401 and 403 establish denial as soon as the headers arrive. Auto mode waits for a confirmed contract. A typed connection rechecks scope access and builds a fresh publication.

Legacy state needs no migration. Its normalized fields can render on restart. Additional approved native fields become available after a healthy poll writes a projection. To rehearse warm-up, restart and rollback from a disposable copy, run the following from the candidate checkout. The verifier uses `~/plug-console-live` for the pinned old code by default. Supply `--legacy-root DIR` to select a different old checkout.

```sh
python3 -IB tests/verify_state_copy.py /tmp/COPY_OF_STATE
```

## Roll back to the legacy console

Before cutover, stop the console and back up its entire state directory (`PLUG_CONSOLE_STATE`), then restart it. To roll back, stop the console, restore that backup as the complete state directory, and restart the legacy console against the restored legacy Plug endpoint. The snapshot, projection sidecar, history, observations and scope contract must come from the same backup.

## Connecting to a marked endpoint

Set `PLUG_CONSOLE_SCOPE_MODE` to `auto` (the default), `legacy`, or `typed`. The console sends a bare `server.hello`. A nonempty `defaultProject` selects legacy. When that field is absent, typed mode requires the boolean `typedScopeSelectors: true` from `node.capabilities`. An explicit mode must match the handshake before data reads can start. An inconclusive handshake appears in console status. A selector rejection initiates a fresh handshake and invalidates the publication and pending reads, even on the same Plug incarnation.

Set `PLUG_CONSOLE_SCOPES` to the path of a JSON file staged from the sealed migration plan. Its entries contain the ontology **selector key**, immutable node ID and optional old project name. For example, a selector called `workspace` can refer to nodes whose native type is `project`.

```json
[{"type":"workspace","id":"0000000001","name":"alpha"}]
```

On a default-free endpoint, the console uses a scoped ontology read to learn the node type, reads one bounded unscoped filtered view and verifies candidates at its ledger revision. Supply an authorized seed in the file for that bootstrap. A cursor or other sign of a partial result fails inventory qualification. Plug's `server.hello` reports authentication mode, and anonymous endpoints can still install per-row read authorization in `internal/server/composition/config.go`. In `internal/core/viewops/run.go`, ordinary `view.run` offsets apply after authorization and the cursor carries the ledger pin and principal but no policy generation. A grant change can therefore move rows across page boundaries at the same pin.

When a default scope applies, the staged file must contain the full intended inventory. The console verifies the advertised default and checks whether previously qualified scopes omitted from the file are still admitted. During qualification it checks an ambiguous `not_found` against a scoped presence response with a matching selector. An admitted scope requires a readable ontology report and a verified target. Authorized empty scopes remain in inventory. A qualified old name can redirect a saved bookmark or carry a feed attribution across the change.

Set `PLUG_CONSOLE_SCOPE_MIGRATION_PIN` to the incarnation and committed migration revision (R) from the verified cutover receipt for this endpoint. The following example uses a synthetic ledger.

```sh
PLUG_CONSOLE_SCOPE_MIGRATION_PIN='{"incarnation":"fixture-ledger","revision":42}'
```

The console reads this setting at startup and rejects an invalid value. Typed mode shows a configuration notice when the pin is unset or its incarnation differs from `server.hello`. The board stays available and applies the usual activity rules. Restart the console after changing the setting.

For a typed record at the configured revision and incarnation, scoped `history.get` reads the current image and the latest retained version at or before the preceding revision. Plug’s cutover removes the legacy `project` field from current records and preserves the earlier images. The console excludes a version timestamp only when the retained version shows that transition for the same record. It then uses the prior activity time, current comments and source timestamps. If the prior image is unavailable, projectless or already typed, the usual version timestamp rules apply.

Use the verified cutover receipt for R. The public `ontology.get` revision identifies the effective source and can advance after the cutover. The console’s scoped history check qualifies individual records and does not validate the configured revision for the whole ledger.

For an authenticated upstream, set `PLUG_CONSOLE_PLUG_TOKEN_FILE` to a readable file containing the bearer token. Browser access continues to use the console's existing loopback and Tailscale admission rules.

The planned deployment uses anonymous loopback reads, 19 project nodes, and a sealed name mapping. Its `in_project` declaration connects issues and gates to projects using `belongs_to`, with `primary: true` selecting the primary project. The console reads these names and the predicate from the effective ontology. A successful scoped query establishes membership. Identifying a primary project also requires the predicate value on a disclosed membership edge.

A typed relationship needs a source record read in its project, a disclosed relationship, and a target record read in an admitted project at the same cohort pin. Its link opens the target in a project that actually returned it. The graph keeps the existing `history.query.parent` and `history.query.link` projection labels. Their inputs include the scoped query and the exact retained source version from `history.get`, which can disclose a parent or outgoing local link omitted by the query.

The effective blocker projection combines the pinned `bead.blocked` listing with direct dependency assertions and the target’s effective status declaration. Only proved causes consume hidden slots. External links, unavailable targets and reasons without sufficient evidence stay undisclosed.

The snapshot and status expose `plug.scopeMode` and `plug.contractGeneration`. Rehearse with the staged inventory and the serving principal on the isolated marked endpoint before deployment.

## Feed continuity at cutover

The first complete typed board publishes before any retained-history feed proofs run. Previously published observations can carry over when their old project maps to a current membership. The background worker checks newer observations against scoped history and publishes each verified event alongside normal record backfill. Pending proofs resume after an anonymous typed restart once the same ledger, authority, scope roster and legacy alias mapping are confirmed. An unavailable proof can leave one event out of the feed.

## Limits of this deployment

The cutover uses one primary project per record and a stable anonymous loopback principal. These limits apply to that deployment.

- The board and the change feed have different recovery requirements. A forced-mode refusal can lose changes newer than the saved board. A closure can be missing if the issue reopened between observations. After a second cutover, a receipt for an abandoned edit can match a replacement occurrence. An old receipt without scope data can also match after a record leaves and returns. A few cutover events may disappear or change read status.
- Imported records can retain source timestamps on later full versions. The imported-base heuristic can then show an earlier activity time for a genuine edit.
- On restart, an idle tab can overwrite another tab’s group expansion settings. A read receipt containing only an event ID can be lost if its scope becomes known after the first board. In a multi-project graph, opening a shared record from a project group can select another readable project.
- A custom milestone rollup that uses `milestone-membership` for scope membership can omit its project endpoint. A custom bookmark with an unrecognized tail under a canonical project path can open the missing-page view. The typed sidebar links to the configured page.
- A catalog upgrade that changes only `methodsHash` can temporarily clear the board if the capability check also reports busy. Changing read grants requires separate qualification of inventory, presence, detail and cached-record withdrawal before an authenticated deployment.
- Use the stopped-console rollback procedure above. Switching contracts while a process or save is in flight can briefly serve a previous generation or restore state from a different publication.

[Console domain and UI vocabulary](vocabulary.md)
