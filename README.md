# Plug console

A Linear-style web console for the Plug ledger. It answers four questions across every Plug project at once:

- **What needs me?** Issues labelled `waiting:<you>`, urgent work that is stuck, open decisions, things waiting on other people, and ledger state that is probably out of date.
- **What is being worked on?** Issues recorded as in progress, split into moving and stalled, plus any live sessions agents report to Plug.
- **What is being delivered, and when?** Milestones (from `milestone:<name>` labels) and epics (issues with sub-issues), with progress, blockers from outside the milestone, and the recorded due date. If no date is recorded it says so, and offers a pace projection only when recent closures support one.
- **What changed?** Creations, closures, comments and observed status changes since you last looked.

Blocked work is shown as lists, never as a graph. The Blocked view groups blocked issues by the issue they wait on, ordered by how much downstream work each one holds up. An issue's panel lists what it is **waiting on** (with an optional full chain) and what it is **holding up**.

## Open it

| From | URL |
|---|---|
| This host, or Paseo's browser on this host | http://127.0.0.1:7790 |
| Over Tailscale (when configured) | `http://<tailscale-host>:7790` or `http://<tailscale-ip>:7790` |

Keyboard: `⌘K` or `/` search, `j`/`k` move, `↵` open, `o` full page, `esc` close, `c` copy ID, `g` then `n`/`c`/`p`/`b`/`m`/`a` to switch views, `?` for the list.

### Browse the ontology

Open **Reference → Ontology** (`#/ontology`). On Format-G stores this opens the shared base ontology. Select a relationship in the diagram to inspect its endpoints and rules. Select a node type to see its fields, workflow, statuses and typed actions. Dashed lines show scope relations backed by declared edge kinds.

**Inspect scope** takes a declared scope type and a node ID. Its bookmark, for example `#/ontology?scopeType=team_scope&scopeId=editorial`, reads that scope’s effective catalog. **View base** returns to the universal definition. The read-only `/api/ontology` route issues `ontology.get` with an explicit management target. Earlier stores still show the schema from the published JSON-LD board, including variants and existing scope bookmarks.

## How it works

`server.py` (Python standard library only) polls the Plug server at `127.0.0.1:7788` and serves the UI plus a small JSON API from the same origin.

- **Issue comments.** With `PLUG_CONSOLE_COMMENTS=1`, open an issue or Peek, write under **Activity**, and select **Post comment**. The console sends the Markdown text using the selected project and Plug principal. Retrying the same draft reuses its idempotency key. Other operations use the read allowlist.
- **Gentle on Plug.** The console serializes RPCs and uses `view.run` to check the global revision. The default wait between completed polls is 10 seconds for legacy endpoints and 12 seconds for typed endpoints. Work in another project can change an issue’s effective blockers. When the revision changes, a new project is discovered, or the 30-minute refresh is due, the console reads `bead.blocked` for every known project in batches, including projects with no stored blocking links. It publishes the board when the blocker and record pages agree on the same ledger incarnation and revision. While a refresh is incomplete, the last published board is marked stale. Per-issue history is cached by revision in `state/history.json`.
- **Live.** Browsers hold a server-sent-events stream and refetch the snapshot when it changes. If Plug stops answering, the UI keeps the last good data and says how old it is.
- **Legacy project discovery.** Every 10 minutes the legacy adapter probes candidate names: the server's default project, the ontology overlays named in Plug's config, and Paseo workspace names. It keeps the names that hold records. Each sweep probes at most 40 names, never-seen names first. A name with no records is re-checked after 6 hours. Found projects are remembered in `state/projects.json`. The typed adapter discovers authorized scope nodes using their immutable IDs. See [scope inventory and configuration](docs/scope-adapter.md#connecting-to-a-marked-endpoint).
- **Private.** It listens only on loopback and the Tailscale address. On the Tailscale side, each caller is identified with `tailscale whois` and must be one of `PLUG_CONSOLE_ALLOW_LOGINS`; everyone else gets 403. A Host-header allowlist blocks DNS rebinding.
- **Honest about freshness.** The stream carries a heartbeat every poll. The page says when Plug isn't answering, when the console itself is unreachable, and how old the data on screen is. Explicit legacy mode can immediately show a matching anonymous loopback board as stale after a restart. Auto mode waits for a confirmed contract, and typed endpoints require fresh scope authorization.

### JSON-LD domain and UI graphs

The backend exposes the normalized ledger as JSON-LD at `/api/graph` and serves
the declarative workspace from `/api/ui-graph`. The stable `pl:` and `ui:`
vocabularies are documented in [docs/vocabulary.md](docs/vocabulary.md). The
view-model contract is in [docs/view-models.md](docs/view-models.md), and the
projects-as-nodes boundary is in [docs/scope-adapter.md](docs/scope-adapter.md).

Edit `ui/default.jsonld` to customize navigation or a view. The browser reloads
a valid edit over the existing SSE connection. For example, changing a view's
`"ui:layout": "ui:list"` to `"ui:layout": "ui:board"` changes its renderer
without a JavaScript change. Adding a `ui:NavItem` with a `ui:view` reference
adds a navigation entry. Unknown fields, types, layouts, and invalid JSON-LD
are shown as configuration errors while the last valid graph remains available.

Actions may be declared in the UI graph for future typed-scope writes. They are
rendered disabled. The issue comment composer uses a dedicated same-origin endpoint.

## Operate

```sh
systemctl --user status plug-console      # service (unit file: plug-console.service)
journalctl --user -u plug-console -f      # logs
curl -s http://127.0.0.1:7790/api/health  # poller state and RPC counters
```

Configuration is via environment variables in the unit: `PLUG_CONSOLE_ME` (whose `waiting:` label means "you"), `PLUG_CONSOLE_ALLOW_LOGINS`, `PLUG_CONSOLE_BIND`, `PLUG_CONSOLE_PORT`, `PLUG_CONSOLE_HOSTS`, `PLUG_CONSOLE_POLL`, `PLUG_CONSOLE_DISCOVERY`, `PLUG_CONSOLE_DISCOVER_PASEO`, `PLUG_CONSOLE_PLUG_URL`.

## Conventions it reads

These come from the ledger itself; nothing is hard-coded per project.

| Signal | Source |
|---|---|
| Waiting on a person | label `waiting:<name>` |
| Milestone membership | label `milestone:<name>`; a header issue whose title starts with the name (for example `M3 · …`) supplies the milestone's title and due date |
| Epic | any issue with sub-issues |
| Blocked | Plug's `bead.blocked` (effective blockers), plus status `blocked`. "Holding up" is the reverse of those effective blockers, so a satisfied link to a closed issue holds nothing up |
| Decision | imported issue type `decision` |
| Status meaning | each project's ontology categories, Plug's full set (`triage`, `backlog`, `unstarted`, `started`, `completed`, `canceled`, and the Beads-era `active`, `wip`, `done`, `frozen`) |
