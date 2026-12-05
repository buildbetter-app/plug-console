# Editing the UI graph

Edit the local JSON-LD file served by `GET /api/ui`. Its default path is `ui/default.jsonld`. A valid save triggers an SSE update, and the browser evaluates the new declarations against the current domain graph. A bad field or filter shows a configuration error with the declaration and path.

To display Ready to start as a board, find `ui/view/ready` in the default graph and apply this layout and grouping to that view.

```json
{"ui:layout":"ui:board","ui:groupBy":"pl:fields.priority"}
```

Its source types, filter, sort and count still apply. To add a sidebar shortcut, declare a `ui:NavItem` that references the view, then add the nav item's ID to the target section's `ui:items` array.

[Complete domain and UI vocabulary, filters and navigation examples](../docs/vocabulary.md) · [Compiler view-model contract and layout examples](../docs/view-models.md) · [Default UI graph](default.jsonld)
