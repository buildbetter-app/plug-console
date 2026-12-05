"""JSON-LD projections for Plug's legacy and typed read models."""
from __future__ import annotations

import hashlib
import json
import math
import re
from collections import Counter, defaultdict
from typing import Any, Iterable, Mapping
from unicodedata import category
from urllib.parse import quote

PL_CONTEXT = {
    "pl": "https://plug.dev/ontology#",
    "plug": "plug:",
    "id": "@id",
    "type": "@type",
    "label": "pl:label",
    "name": "pl:name",
    "title": "pl:title",
    "description": "pl:description",
    "status": "pl:status",
    "category": "pl:category",
    "priority": "pl:priority",
    "revision": "pl:revision",
    "createdAt": "pl:createdAt",
    "updatedAt": "pl:updatedAt",
    "dueAt": "pl:dueAt",
    "scope": {"@id": "pl:scope", "@type": "@id"},
    "parent": {"@id": "pl:parent", "@type": "@id"},
    "links": {"@id": "pl:edge", "@container": "@set"},
    "from": {"@id": "pl:from", "@type": "@id"},
    "to": {"@id": "pl:to", "@type": "@id"},
    "relation": "pl:relation",
    "properties": "pl:properties",
    "derived": "pl:derived",
    "ontology": {"@id": "pl:ontology", "@type": "@id"},
}


def _slug(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", (value or "").strip().lower()).strip("-")


def _ontology_token(name: str) -> str:
    """Encode the exact key as one URI segment, including empty or dot segments."""
    if name in ("", ".", ".."):
        return "!" + name  # quote() escapes a literal exclamation mark.
    return quote(name, safe="")


def _declarations(value: Any) -> Iterable[tuple[str, Mapping]]:
    if isinstance(value, Mapping):
        for name, spec in value.items():
            if isinstance(name, str) and isinstance(spec, Mapping):
                yield name, spec


def _attributes(spec: Mapping, strings: tuple = (), booleans: tuple = ()) -> dict:
    result = {key: spec[key] for key in strings if isinstance(spec.get(key), str)}
    result.update({key: spec[key] for key in booleans if isinstance(spec.get(key), bool)})
    return result


def _strings(value: Any) -> list[str]:
    return [item for item in value if isinstance(item, str)] if isinstance(value, list) else []


def _status_declarations(declarations: Any) -> dict:
    return {name: _attributes(spec, ("name", "category", "outcome"), ("archived",))
            for name, spec in _declarations(declarations)}


def _field_declarations(declarations: Any) -> dict:
    fields = {}
    for name, spec in _declarations(declarations):
        field = _attributes(spec, ("type", "label"), ("required",))
        for key in ("values", "target_types"):
            if isinstance(spec.get(key), list):
                field[key] = _strings(spec[key])
        fields[name] = field
    return fields


def _public_literal(value: Any) -> bool:
    return (type(value) in (str, bool, int) or type(value) is float and math.isfinite(value)
            or isinstance(value, list) and all(isinstance(element, str) for element in value))


def _scope_predicate(spec: Mapping) -> dict:
    rule = _attributes(spec, ("property", "mode"))
    rule.update({key: spec[key] for key in ("min", "max") if type(spec.get(key)) is int})
    if _public_literal(spec.get("equals")):
        value = spec["equals"]
        rule["equals"] = list(value) if isinstance(value, list) else value
    return rule


def _scope_membership(spec: Mapping) -> dict:
    membership = _attributes(spec, booleans=("allow_nested_scopes",))
    if isinstance(spec.get("active"), Mapping):
        membership["active"] = {key: spec["active"][key] for key in ("min", "max")
                                if type(spec["active"].get(key)) is int}
    if isinstance(spec.get("overlay"), Mapping):
        membership["overlay"] = _scope_predicate(spec["overlay"])
    if isinstance(spec.get("predicates"), list):
        membership["predicates"] = [_scope_predicate(rule) for rule in spec["predicates"]
                                    if isinstance(rule, Mapping)]
    return membership


def public_ontology(ontology: Any) -> dict[str, Any]:
    """Select UI declarations without copying guards, owners, defaults or plugin config."""
    document = ontology if isinstance(ontology, Mapping) else {}
    types = {}
    for name, spec in _declarations(document.get("types")):
        item = _attributes(spec, ("name", "workflow"), ("archived", "ready_eligible", "degraded"))
        item["fields"] = _field_declarations(spec.get("fields"))
        types[name] = item
    workflows = {}
    for name, spec in _declarations(document.get("workflows")):
        workflow = _attributes(spec, ("initial",), ("archived",))
        workflow["statuses"] = _strings(spec.get("statuses"))
        slots = spec.get("slots")
        if isinstance(slots, Mapping):
            workflow["slots"] = _attributes(slots, ("claim", "close", "reopen", "fail", "cancel", "defer"))
        transitions = []
        rules = spec.get("transitions")
        if isinstance(rules, list):
            for rule in rules:
                if not isinstance(rule, Mapping) or not isinstance(rule.get("to"), str):
                    continue
                transition = {"to": rule["to"]}
                sources = rule.get("from")
                if isinstance(sources, str):  # Older projections used a scalar.
                    transition["from"] = [sources]
                elif isinstance(sources, list):
                    transition["from"] = _strings(sources)
                transitions.append(transition)
        workflow["transitions"] = transitions
        workflows[name] = workflow
    public = {"statuses": _status_declarations(document.get("statuses")), "types": types, "workflows": workflows}
    if isinstance(document.get("scope_types"), Mapping):
        scope_types = public["scope_types"] = {}
        for name, spec in _declarations(document["scope_types"]):
            declaration = scope_types[name] = _attributes(spec, ("node_type",), ("archived",))
            if isinstance(spec.get("active"), Mapping):
                declaration["active"] = {"status_categories": _strings(spec["active"].get("status_categories"))}
    if isinstance(document.get("scope_relations"), Mapping):
        relations = public["scope_relations"] = {}
        for name, spec in _declarations(document["scope_relations"]):
            relation = relations[name] = _attributes(spec, ("edge_kind",), ("directed", "archived"))
            for key in ("source_types", "target_scope_types"):
                relation[key] = _strings(spec.get(key))
            if isinstance(spec.get("membership"), Mapping):
                relation["membership"] = _scope_membership(spec["membership"])
    if isinstance(document.get("edge_kinds"), Mapping):
        public["edge_kinds"] = {
            name: {**_attributes(spec, ("name",), ("archived",)),
                   "properties": _field_declarations(spec.get("properties"))}
            for name, spec in _declarations(document["edge_kinds"])
        }
    return public


def scope_selector(key: Any) -> dict[str, str] | None:
    """Decode a store key without changing either wire string."""
    if not isinstance(key, str) or "/" not in key:
        return None
    selector, record = key.split("/", 1)
    if any(not part or part.strip() != part or any(category(c) in ("Cc", "Cs") for c in part)
           for part in (selector, record)):
        return None
    if any(c in selector for c in ". /\\*"):
        return None
    return {"type": selector, "id": record}


def typed_record_uri(record: Any) -> str | None:
    """Use Plug's flat URI where possible and an opaque console ID otherwise."""
    if not isinstance(record, str) or not record or any(category(c) == "Cs" for c in record):
        return None
    if record not in (".", "..") and not any(c in "/\\" or category(c) == "Cc" for c in record):
        # Match net/url.PathEscape's unescaped path-segment punctuation.
        return "plug:///" + quote(record, safe="$&+:=@")
    return "urn:plug-console:typed:record:" + quote(record, safe="")


class CohortAdmission:
    """Membership proved by record reads at one cohort pin."""

    def __init__(self, members_by_scope: Mapping[str, Iterable[str]]):
        self._members_by_scope = {scope: frozenset(records) for scope, records in members_by_scope.items()}
        self._records = frozenset(record for records in self._members_by_scope.values() for record in records)

    def allows(self, scope: str, record_id: str, target_id: str) -> bool:
        return (isinstance(scope, str) and isinstance(record_id, str) and isinstance(target_id, str)
                and record_id in self._members_by_scope.get(scope, ()) and target_id in self._records)


def _legacy_project_id(name: str) -> str:
    # Project names are only an input to the adapter.  The digest makes the
    # generated node ID stable and avoids exposing a display name as identity.
    digest = hashlib.sha256((name or "").encode("utf-8")).hexdigest()[:24]
    return f"plug://legacy/project/{digest}"


def canonical_id(value: Any, authority: str = "legacy") -> str | None:
    """Return a canonical Plug URI for an immutable record ID.

    Plug record IDs are store-wide identifiers, so the project scope is a
    relation on the node rather than part of the record URI. Project nodes
    themselves use ``_legacy_project_id`` until typed scope IDs are available.
    """
    if isinstance(value, Mapping):
        value = value.get("id") or value.get("@id")
    if not isinstance(value, str) or not value:
        return None
    if value.startswith("plug://"):
        return value
    return f"plug://{authority}/{value.lstrip('/')}"


def legacy_project_node(name: str, project: Mapping[str, Any] | None = None) -> dict[str, Any]:
    project = project or {}
    pid = _legacy_project_id(name)
    return {
        "@id": pid,
        "@type": "pl:Project",
        "pl:name": name,
        "pl:title": name,
        "pl:fields": {"title": name, "name": name},
        "pl:slug": _slug(name),
        "pl:legacy": True,
        "pl:recordCount": project.get("count", len(project.get("raw") or [])),
        "pl:head": project.get("head"),
        "pl:fetchedAt": project.get("fetchedAt"),
        "pl:error": project.get("error"),
    }


def _node_type(record: Mapping[str, Any]) -> str:
    raw_type = str(record.get("type") or "issue")
    if raw_type.startswith("pl:"):
        return raw_type
    # Preserve arbitrary ontology types while giving legacy issue records a
    # useful canonical class.
    return "pl:" + re.sub(r"[^A-Za-z0-9_-]", "", raw_type.title())


def _edge_id(source: str, target: str, relation: str, ordinal: int) -> str:
    digest = hashlib.sha256(f"{source}|{target}|{relation}|{ordinal}".encode()).hexdigest()[:20]
    return f"plug://legacy/edge/{digest}"


def _item_node(item: Mapping[str, Any], project_id: str | None, identify=canonical_id) -> dict[str, Any]:
    iid = identify(item.get("id"))
    if iid is None:
        return {}
    marked = item.get("markedBlocked")
    field_values: dict[str, Any] = {
        "id": item.get("id"),
        "title": item.get("title"),
        "description": item.get("description") or "",
        "status": item.get("status"),
        "kind": item.get("kind"),
        "category": item.get("category"),
        "lifecycle": item.get("cls"),
        "priority": item.get("priority"),
        "revision": item.get("revision"),
        "createdAt": item.get("createdAt"),
        "lastActivity": item.get("lastActivity"),
        "dueAt": item.get("dueAt"),
        "assignee": item.get("assignee"),
        "owner": item.get("owner"),
        "labels": list(item.get("labels") or []),
        "readyEligible": bool(item.get("readyEligible")),
        "markedBlocked": marked,
        "outcome": item.get("outcome"),
        "blockedHidden": item.get("blockedHidden"),
        "closedAt": item.get("closedAt"),
        "startedAt": item.get("startedAt"),
        "template": bool(item.get("template")),
        "lastActivitySource": item.get("lastActivitySource"),
        "commentCount": item.get("commentCount"),
    }
    # Only the adapter constructs exportedFields, from typed, opted-in values.
    field_values.update(item.get("exportedFields") or {})
    field_values = {k: v for k, v in field_values.items() if v is not None}
    fields: dict[str, Any] = {
        "@id": iid,
        "@type": _node_type(item),
        "pl:typeKey": item.get("type") or "issue",
        "pl:title": item.get("title"),
        "pl:name": item.get("name"),
        "pl:slug": item.get("slug"),
        "pl:readCommand": item.get("readCommand"),
        "pl:description": item.get("description") or "",
        "pl:status": item.get("status"),
        "pl:kind": item.get("kind"),
        "pl:category": item.get("category"),
        "pl:lifecycle": item.get("cls"),
        "pl:priority": item.get("priority"),
        "pl:revision": item.get("revision"),
        "pl:createdAt": item.get("createdAt"),
        "pl:lastActivity": item.get("lastActivity"),
        "pl:dueAt": item.get("dueAt"),
        "pl:assignee": item.get("assignee"),
        "pl:owner": item.get("owner"),
        "pl:labels": list(item.get("labels") or []),
        "pl:readyEligible": bool(item.get("readyEligible")),
        "pl:markedBlocked": marked,
        "pl:outcome": item.get("outcome"),
        "pl:blockedHidden": item.get("blockedHidden"),
        "pl:closedAt": item.get("closedAt"),
        "pl:startedAt": item.get("startedAt"),
        "pl:template": bool(item.get("template")),
        "pl:lastActivitySource": item.get("lastActivitySource"),
        "pl:commentCount": item.get("commentCount"),
        "pl:historyLoaded": bool(item.get("historyLoaded")),
        "pl:scope": {"@id": project_id} if project_id else None,
        # Generic renderers consume pl:fields. Direct pl:* aliases remain for
        # the legacy UI and are intentionally kept in this compatibility slice.
        "pl:fields": field_values,
    }
    parent = identify(item.get("parent"))
    if parent:
        fields["pl:parent"] = {"@id": parent}
    # Keep nulls out of the graph.  Presence of a property is meaningful to a
    # generic renderer and null should not look like an asserted empty value.
    return {k: v for k, v in fields.items() if v is not None}


def _edge_nodes(item: Mapping[str, Any], source_id: str, project_id: str) -> list[dict[str, Any]]:
    edges: list[dict[str, Any]] = []
    ordinal = 0
    # Membership is an edge resource as well as the convenient node property
    # on the item.  The cutover adapter will populate the authoritative
    # ``home`` property from the typed scope relation.
    edges.append({
        "@id": _edge_id(source_id, project_id, "scope", ordinal),
        "@type": "pl:Edge",
        "pl:from": {"@id": source_id},
        "pl:to": {"@id": project_id},
        "pl:relation": "scope",
        "pl:kind": "scope",
        "pl:properties": {"home": True},
        "pl:derived": True,
        "pl:source": "legacy.project",
    })
    ordinal += 1
    for link in item.get("links") or []:
        target = canonical_id(link.get("to"))
        if not target:
            continue
        relation = str(link.get("kind") or "related")
        properties = {"scope": {"@id": project_id}}
        if relation == "scope" and isinstance(link.get("properties"), Mapping):
            for key in ("home", "archived"):
                value = link["properties"].get(key)
                if isinstance(value, bool):
                    properties[key] = value
        edges.append({
            "@id": _edge_id(source_id, target, relation, ordinal),
            "@type": "pl:Edge",
            "pl:from": {"@id": source_id},
            "pl:to": {"@id": target},
            "pl:relation": relation,
            "pl:kind": relation,
            "pl:properties": properties,
            "pl:derived": False,
        })
        ordinal += 1
    parent = canonical_id(item.get("parent"))
    if parent:
        edges.append({
            "@id": _edge_id(parent, source_id, "parent-child", ordinal),
            "@type": "pl:Edge",
            "pl:from": {"@id": parent},
            "pl:to": {"@id": source_id},
            "pl:relation": "parent-child",
            "pl:kind": "parent-child",
            "pl:properties": {"scope": {"@id": project_id}},
            "pl:derived": False,
        })
        ordinal += 1
    for target in item.get("blockedBy") or []:
        if isinstance(target, Mapping):
            target = target.get("id") or target.get("to")
        target_id = canonical_id(target)
        if not target_id:
            continue
        edges.append({
            "@id": _edge_id(source_id, target_id, "blocks", ordinal),
            "@type": "pl:Edge",
            "pl:from": {"@id": target_id},
            "pl:to": {"@id": source_id},
            "pl:relation": "blocks",
            "pl:kind": "blocks",
            "pl:properties": {"scope": {"@id": project_id}},
            "pl:derived": True,
            "pl:source": "bead.blocked",
        })
        ordinal += 1
    return edges


def _ontology_nodes(projects: Iterable[Mapping[str, Any]], project_ids: Mapping[str, str], *,
                    typed=False) -> list[dict[str, Any]]:
    nodes: list[dict[str, Any]] = []
    for project in projects:
        name = project.get("name")
        if not name:
            continue
        pid = project_ids[name]
        ontology_id = _scope_ontology_id(pid) if typed else f"{pid}/ontology"
        ontology_ref = {"@id": ontology_id}
        ontology = public_ontology(project.get("ontology"))
        statuses = ontology["statuses"]
        # A restored compatibility snapshot may have status facts only in the
        # project map. Both maps are detached and contain only selected fields.
        for key, spec in _status_declarations(project.get("statuses")).items():
            statuses.setdefault(key, {}).update(spec)
        status_refs = []
        for key, spec in sorted(statuses.items()):
            sid = f"{ontology_id}/status/{_ontology_token(key)}"
            status_refs.append({"@id": sid})
            nodes.append({
                "@id": sid, "@type": "pl:Status", "pl:name": key, "pl:ontology": ontology_ref,
                **{f"pl:{k}": spec[k] for k in ("category", "outcome", "archived") if k in spec},
            })
        type_refs = []
        for type_name, spec in sorted(ontology["types"].items()):
            type_id = f"{ontology_id}/type/{_ontology_token(type_name)}"
            type_refs.append({"@id": type_id})
            field_refs = []
            for field_name, declaration in sorted(spec["fields"].items()):
                field_id = f"{type_id}/field/{_ontology_token(field_name)}"
                field_refs.append({"@id": field_id})
                nodes.append({
                    "@id": field_id, "@type": "pl:Field", "pl:name": field_name,
                    "pl:nodeType": {"@id": type_id},
                    "pl:datatype": declaration.get("type", "string"),
                    "pl:values": declaration.get("values", []),
                    "pl:targetTypes": declaration.get("target_types", []),
                    **{f"pl:{k}": declaration[k] for k in ("required", "label") if k in declaration},
                })
            node_type = {
                "@id": type_id, "@type": "pl:NodeType", "pl:name": type_name,
                "pl:fields": field_refs, "pl:ontology": ontology_ref,
                **{f"pl:{k}": spec[k] for k in ("archived", "degraded") if k in spec},
            }
            if "ready_eligible" in spec:
                node_type["pl:readyEligible"] = spec["ready_eligible"]
            if "workflow" in spec:
                node_type["pl:workflow"] = {"@id": f"{ontology_id}/workflow/{_ontology_token(spec['workflow'])}"}
            nodes.append(node_type)
        workflow_refs = []
        for workflow_name, spec in sorted(ontology["workflows"].items()):
            workflow_id = f"{ontology_id}/workflow/{_ontology_token(workflow_name)}"
            workflow_refs.append({"@id": workflow_id})
            transition_refs = []
            for ordinal, rule in enumerate(spec["transitions"]):
                transition_id = f"{workflow_id}/transition/{ordinal}"
                transition_refs.append({"@id": transition_id})
                nodes.append({
                    "@id": transition_id, "@type": "pl:Transition", "pl:workflow": {"@id": workflow_id},
                    **{f"pl:{k}": value for k, value in rule.items()},
                })
            nodes.append({
                "@id": workflow_id, "@type": "pl:Workflow", "pl:name": workflow_name,
                "pl:statuses": [{"@id": f"{ontology_id}/status/{_ontology_token(key)}"} for key in spec["statuses"]],
                "pl:transitions": transition_refs, "pl:ontology": ontology_ref,
                **{f"pl:{k}": spec[k] for k in ("initial", "slots", "archived") if k in spec},
            })
        document_node = {
            "@id": ontology_id, "@type": "pl:Ontology", "pl:scope": {"@id": pid},
            "pl:statuses": status_refs, "pl:nodeTypes": type_refs, "pl:workflows": workflow_refs,
            "pl:source": "ontology.get" if typed else "legacy.ontology.get",
        }
        if typed:
            for section, predicate in (("scope_types", "pl:scopeTypes"), ("scope_relations", "pl:scopeRelations")):
                if section in ontology:
                    document_node[predicate] = ontology[section]
        if typed and "edge_kinds" in ontology:
            refs = document_node["pl:edgeKinds"] = []
            for key, spec in sorted(ontology["edge_kinds"].items()):
                edge_id = f"{ontology_id}/edge-kind/{_ontology_token(key)}"
                refs.append({"@id": edge_id})
                nodes.append({
                    "@id": edge_id, "@type": "pl:EdgeKind", "pl:name": key,
                    "pl:ontology": ontology_ref, "pl:properties": spec["properties"],
                    **{f"pl:{k}": spec[k] for k in ("archived",) if k in spec},
                })
        nodes.append(document_node)
    return nodes


def _derived_nodes(snapshot: Mapping[str, Any], project_ids: Mapping[str, str]) -> list[dict[str, Any]]:
    """Project label rollups as ordinary graph nodes.

    These are read-model nodes, not new Plug records. They let the generic UI
    graph address milestone rollups without a special snapshot path, while the
    source label remains visible on each membership edge.
    """
    nodes: list[dict[str, Any]] = []
    seen_milestones: dict[tuple[str, str], dict[str, Any]] = {}
    ordinal = 0
    for item in snapshot.get("items") or []:
        if not isinstance(item, Mapping):
            continue
        project = str(item.get("project") or "")
        scope_id = project_ids.get(project)
        item_id = canonical_id(item.get("id"))
        for label in item.get("labels") or []:
            if not isinstance(label, str) or ":" not in label:
                continue
            namespace, value = label.split(":", 1)
            if namespace.lower() != "milestone" or not value.strip():
                continue
            key = (project, value.strip().lower())
            milestone = seen_milestones.get(key)
            if milestone is None:
                digest = hashlib.sha256(f"{project}|{value.strip().lower()}".encode()).hexdigest()[:24]
                milestone_id = f"plug://legacy/milestone/{digest}"
                milestone = {
                    "@id": milestone_id,
                    "@type": "pl:Milestone",
                    "pl:title": value.strip(),
                    "pl:name": value.strip(),
                    "pl:scope": {"@id": scope_id} if scope_id else None,
                    "pl:fields": {"title": value.strip(), "labels": [label]},
                    "pl:legacy": True,
                    "pl:derived": True,
                    "pl:source": "label_namespace",
                }
                seen_milestones[key] = milestone
                nodes.append(milestone)
                if scope_id:
                    nodes.append({
                        "@id": _edge_id(milestone_id, scope_id, "scope", 0),
                        "@type": "pl:Edge", "pl:relation": "scope", "pl:kind": "scope",
                        "pl:from": {"@id": milestone_id}, "pl:to": {"@id": scope_id},
                        "pl:properties": {"home": True}, "pl:derived": True, "pl:source": "label_namespace",
                    })
            if item_id:
                nodes.append({
                    "@id": _edge_id(milestone["@id"], item_id, "milestoneMembership", ordinal),
                    "@type": "pl:Edge",
                    "pl:from": {"@id": milestone["@id"]},
                    "pl:to": {"@id": item_id},
                    "pl:relation": "milestoneMembership",
                    "pl:kind": "milestoneMembership",
                    "pl:properties": {"label": label},
                    "pl:derived": True,
                    "pl:source": "label_namespace",
                })
                ordinal += 1
    return nodes


PUBLIC_EVENT_KEYS = (
    "kind", "time", "id", "project", "revision", "nodeType", "field", "fieldType", "fieldLabel",
    "from", "to", "toClass", "op", "linkKind", "added", "removed", "text", "who",
    "actor", "title", "summary", "observed", "canceled", "nodeId", "scopeNode",
)


def change_key(event):
    """A transition revision identifies an observation even if backfill refines its time."""
    kind = event.get("kind")
    revision = event.get("revision")
    when = revision if revision is not None and kind in {"closed", "status", "field", "labels", "link"} else event.get("time")
    key = [event.get("project"), event.get("id"), kind, when]
    if kind == "field":
        key.append(event.get("field"))
    elif kind == "link":
        key.extend([event.get("op"), event.get("to"), event.get("linkKind")])
    elif kind == "comment":
        key.extend([event.get("who"), event.get("text")])
    return json.dumps(key, separators=(",", ":"), sort_keys=True)


def _change_node(event, change_id, target_ref, scope_ref):
    event_fields = {
        "kind": event.get("kind"),
        "time": event.get("time"),
        "target": target_ref,
        "nodeId": target_ref,
        "scopeNode": scope_ref,
        "field": event.get("field"),
        "fieldLabel": event.get("fieldLabel"),
        "added": event.get("added"),
        "removed": event.get("removed"),
        "from": event.get("from"),
        "to": event.get("to"),
        "op": event.get("op"),
        "linkKind": event.get("linkKind"),
        "text": event.get("text"),
        "actor": event.get("who") or event.get("actor"),
        "who": event.get("who"),
        "canceled": event.get("canceled"),
        "observed": event.get("observed"),
        "revision": event.get("revision"),
        "title": event.get("title"),
        "summary": event.get("text") or event.get("title") or event.get("kind"),
    }
    event_fields = {k: v for k, v in event_fields.items() if v is not None}
    return {
        "@id": change_id,
        "@type": "pl:Change",
        "pl:kind": event.get("kind"),
        "pl:time": event.get("time"),
        "pl:target": target_ref,
        "pl:nodeId": target_ref,
        "pl:scopeNode": scope_ref,
        "pl:field": event.get("field"),
        "pl:fieldLabel": event.get("fieldLabel"),
        "pl:added": event.get("added"),
        "pl:removed": event.get("removed"),
        "pl:from": event.get("from"),
        "pl:to": event.get("to"),
        "pl:op": event.get("op"),
        "pl:linkKind": event.get("linkKind"),
        "pl:text": event.get("text"),
        "pl:actor": event.get("who") or event.get("actor"),
        "pl:who": event.get("who"),
        "pl:canceled": event.get("canceled"),
        "pl:observed": event.get("observed"),
        "pl:revision": event.get("revision"),
        "pl:title": event.get("title"),
        "pl:summary": event.get("text") or event.get("title") or event.get("kind"),
        "pl:scope": scope_ref,
        "pl:fields": event_fields,
        "pl:sourceEvent": {k: event[k] for k in PUBLIC_EVENT_KEYS if k in event},
    }


def legacy_domain_graph(snapshot: Mapping[str, Any], projects: Iterable[Mapping[str, Any]] | None = None) -> dict[str, Any]:
    """Project the normalized snapshot into the stable JSON-LD domain graph.

    ``projects`` may be supplied with live Store project records to retain the
    scoped ontology declarations. The normal snapshot remains sufficient for the
    stable project/status projection and keeps this function fixture-friendly.
    """
    project_rows = list(projects if projects is not None else snapshot.get("projects") or [])
    project_ids = {str(p.get("name")): _legacy_project_id(str(p.get("name"))) for p in project_rows if p.get("name")}
    graph: list[dict[str, Any]] = []
    for p in project_rows:
        name = str(p.get("name") or "")
        if name:
            graph.append(legacy_project_node(name, p))
    for item in snapshot.get("items") or []:
        if not isinstance(item, Mapping):
            continue
        name = str(item.get("project") or "")
        pid = project_ids.get(name) or _legacy_project_id(name)
        node = _item_node(item, pid)
        if not node.get("@id"):
            continue
        graph.append(node)
        graph.extend(_edge_nodes(item, node["@id"], pid))
    # Feed entries are read-model facts. Exposing them as pl:Change nodes lets
    # the declarative feed views use the same generic source/filter machinery
    # as issue and milestone nodes.
    seen_changes = set()
    for event in snapshot.get("feed") or []:
        if not isinstance(event, Mapping):
            continue
        project = str(event.get("project") or "")
        target = canonical_id(event.get("id") or event.get("target"))
        scope_id = project_ids.get(project)
        target_ref = {"@id": target} if target else None
        scope_ref = {"@id": scope_id} if scope_id else None
        digest = hashlib.sha256(change_key(event).encode()).hexdigest()[:24]
        change_id = f"plug://legacy/change/{digest}"
        if change_id in seen_changes:
            continue
        seen_changes.add(change_id)
        graph.append(_change_node(event, change_id, target_ref, scope_ref))
        if scope_ref:
            graph.append({
                "@id": _edge_id(change_id, scope_id, "scope", 0), "@type": "pl:Edge",
                "pl:from": {"@id": change_id}, "pl:to": scope_ref, "pl:relation": "scope",
                "pl:kind": "scope", "pl:properties": {"home": True}, "pl:derived": True,
                "pl:source": "legacy.event",
            })
    graph.extend(_derived_nodes(snapshot, project_ids))
    graph.extend(_ontology_nodes(project_rows, project_ids))
    return _domain_document(snapshot, graph)


def _domain_document(snapshot, graph, *, typed=False):
    plug = snapshot.get("plug") or {}
    freshness_keys = ("status", "lastCheckAt", "lastOkAt", "error", "errorSince", "restored",
                      "bootId", "scopeMode", "contractGeneration")
    freshness = {
        key: plug[key] for key in freshness_keys if key in plug
    }
    return {
        "@context": PL_CONTEXT,
        "@id": "urn:plug-console:typed:graph" if typed else "plug://legacy/graph",
        "@type": "pl:DomainGraph",
        **({"pl:scopeMode": plug.get("scopeMode", "typed"),
            "pl:contractGeneration": plug.get("contractGeneration")} if typed else {}),
        "pl:generatedAt": snapshot.get("generatedAt"),
        "pl:version": snapshot.get("version"),
        "pl:incarnation": plug.get("incarnation"),
        "pl:revision": plug.get("revision"),
        "pl:me": snapshot.get("me"),
        "pl:freshness": freshness,
        "@graph": graph,
    }


def _scope_ontology_id(scope_uri: str) -> str:
    return "urn:plug-console:typed:ontology:" + quote(scope_uri, safe="")


def _typed_edge(source, target, relation, kind, provenance, *, properties=None, derived=False, membership=False):
    identity = json.dumps([source, target, relation, kind, provenance, properties], sort_keys=True)
    digest = hashlib.sha256(identity.encode()).hexdigest()[:24]
    return {
        "@id": f"urn:plug-console:typed:edge:{digest}", "@type": "pl:Edge",
        "pl:from": {"@id": source}, "pl:to": {"@id": target},
        "pl:relation": relation, "pl:properties": properties or {},
        **({"pl:kind": kind} if kind is not None else {}),
        "pl:derived": derived, "pl:source": provenance, "pl:membership": membership,
    }


def _cohort_binding(ontology, scope_type, record_type):
    matches = [(name, spec["edge_kind"]) for name, spec in (ontology.get("scope_relations") or {}).items()
               if not spec.get("archived") and spec.get("directed") and spec.get("edge_kind")
               and scope_type in spec["target_scope_types"] and record_type in spec["source_types"]]
    return matches[0] if len(matches) == 1 else None


def _typed_scope_node(project, selector, uri):
    scope_type = selector["type"]
    ontology = project.get("ontology") or {}
    declaration = (ontology.get("scope_types") or {}).get(scope_type) or {}
    node_type = declaration.get("node_type")
    title = project.get("displayName") or selector["id"]
    fields = {
        "id": selector["id"], "name": title, "title": title, "scopeKey": project["name"], "scopeType": scope_type,
        "legacyNames": project.get("aliases") or [], "recordCount": project.get("count", 0),
        **{key: project[key] for key in ("head", "fetchedAt", "error", "presence", "presenceOk", "presenceAt")
           if project.get(key) is not None},
    }
    return {
        "@id": uri, "@type": _node_type({"type": node_type}) if node_type else "pl:Scope",
        **({"pl:typeKey": node_type} if node_type else {}),
        "pl:ontology": {"@id": _scope_ontology_id(uri)}, "pl:fields": fields,
        **{f"pl:{key}": value for key, value in fields.items()},
    }


def _common_values(rows):
    return {key: value for key, value in rows[0].items()
            if all(key in row and type(row[key]) is type(value) and row[key] == value for row in rows[1:])}


def _typed_record_node(rows, project_ids, admission, refs_by_scope):
    projected = []
    scoped = {}
    for scope, row in rows.items():
        scope_uri = project_ids[scope]
        ident = row["id"]
        blockers = dict.fromkeys(_strings(row.get("blockedBy")))
        blocked_by = [{"@id": typed_record_uri(key)} for key in blockers if admission.allows(scope, ident, key)]
        hidden = row.get("blockedHidden")
        hidden = (hidden if type(hidden) is int and hidden >= 0 else 0) + len(blockers) - len(blocked_by)
        parent = row.get("parent")
        visible_parent = parent if admission.allows(scope, ident, parent) else None
        display = _item_node({**row, "parent": visible_parent}, None, typed_record_uri)
        facts = {
            "ontology": {"@id": _scope_ontology_id(scope_uri)},
            "readCommand": row.get("readCommand"),
            "parent": display.get("pl:parent"),
            "parentExists": bool(parent or row.get("parentExists")),
            "blockedBy": blocked_by,
            "blockedHidden": hidden,
        }
        scoped[scope_uri] = {key: value for key, value in facts.items() if value is not None}
        # Exported custom references retain their query-local policy.
        for key, value in (row.get("exportedFields") or {}).items():
            if isinstance(value, Mapping):
                uri = value.get("@id")
                if not isinstance(uri, str) or uri not in refs_by_scope[scope]:
                    display["pl:fields"].pop(key, None)
        projected.append(display)
    node = _common_values(projected)
    node["pl:fields"] = _common_values([row["pl:fields"] for row in projected])
    node["pl:scopes"] = [{"@id": uri} for uri in scoped]
    node["pl:scopedFacts"] = scoped
    # A command may use any proven access context. No selection establishes home.
    if command := next((facts.get("readCommand") for facts in scoped.values() if facts.get("readCommand")), None):
        node["pl:readCommand"] = command
    if len(scoped) == 1:
        uri, facts = next(iter(scoped.items()))
        node["pl:scope"] = {"@id": uri}
        node["pl:ontology"] = facts["ontology"]
    if all(facts["parentExists"] for facts in scoped.values()):
        node["pl:parentExists"] = True
    return node


def _typed_record_edges(node, rows, projects, project_ids, selectors, admission):
    source = node["@id"]
    for scope, row in rows.items():
        binding = _cohort_binding(projects[scope].get("ontology") or {},
                                  selectors[scope]["type"], row.get("type") or "issue")
        relation, kind = binding or ("urn:plug-console:typed:query-membership", None)
        # Query selection establishes inclusion. It does not return native edge properties.
        yield _typed_edge(source, project_ids[scope], relation, kind, "history.query",
                          derived=True, membership=True)

    facts = node["pl:scopedFacts"].values()
    blockers = sorted({ref["@id"] for fact in facts for ref in fact["blockedBy"]})
    # Hidden counts have no identity that would let us merge them across observations.
    hidden = max(fact["blockedHidden"] for fact in facts)
    node.update({"pl:blockedHidden": hidden, "pl:blockedBy": [{"@id": target} for target in blockers]})
    node["pl:fields"]["blockedHidden"] = hidden
    for target in blockers:
        yield _typed_edge(target, source, "blocks", "blocks", "bead.blocked", derived=True)

    for parent in sorted({fact["parent"]["@id"] for fact in facts if "parent" in fact}):
        yield _typed_edge(parent, source, "parent-child", "parent-child", "history.query.parent")

    links = set()
    for scope, row in rows.items():
        observed = row.get("links")
        for link in observed if isinstance(observed, list) else []:
            if (not isinstance(link, Mapping) or link.get("targetKind") != "local"
                    or (link.get("external") is not None and link.get("external") is not False)):
                continue
            origin, target, kind = link.get("from"), link.get("to"), link.get("kind")
            if (row["id"] in (origin, target) and isinstance(kind, str) and kind
                    and admission.allows(scope, origin, target)):
                links.add((typed_record_uri(origin), typed_record_uri(target), kind,
                           json.dumps(link.get("properties") or {}, sort_keys=True)))
    for origin, target, kind, properties in sorted(links):
        # An embedded link supplies a kind without naming a scope relation.
        relation = f"urn:plug-console:typed:link-kind:{_ontology_token(kind)}"
        yield _typed_edge(origin, target, relation, kind, "history.query.link", properties=json.loads(properties))


def _typed_changes(feed, project_ids):
    changes = defaultdict(dict)
    for event in feed:
        target = typed_record_uri(event["id"])
        occurrence = change_key({**event, "id": target, "project": None})
        for scope in event["scopeKeys"]:
            changes[(target, occurrence)][project_ids[scope]] = event
    for (target, occurrence), scoped in changes.items():
        scopes = [{"@id": scope} for scope in sorted(scoped)]
        common = _common_values(list(scoped.values()))
        ident = hashlib.sha256(occurrence.encode()).hexdigest()[:24]
        target_ref = {"@id": target}
        event = {**common, "nodeId": target_ref, "scopeNode": scopes[0]}
        change = _change_node(event, f"urn:plug-console:typed:change:{ident}", target_ref, scopes[0])
        change["pl:scopeNodes"] = scopes
        if event.get("kind") == "link" and (linked := typed_record_uri(event.get("to"))):
            change["pl:linkTarget"] = {"@id": linked}
        yield change
        for scope in scopes:
            yield _typed_edge(change["@id"], scope["@id"], "scope", "scope", "console.feed", derived=True)


def typed_domain_graph(snapshot: Mapping[str, Any]) -> dict[str, Any]:
    """Project one durable record per ID with independently observed cohorts."""
    projects = {row["name"]: row for row in snapshot["projects"]
                if isinstance(row, Mapping) and scope_selector(row.get("name"))}
    selectors = {key: scope_selector(key) for key in projects}
    project_ids = {key: typed_record_uri(selector["id"]) for key, selector in selectors.items()}
    counts = Counter(project_ids.values())
    project_ids = {key: uri for key, uri in project_ids.items() if counts[uri] == 1}
    scope_nodes = {uri: _typed_scope_node(projects[key], selectors[key], uri) for key, uri in project_ids.items()}
    records = defaultdict(dict)
    members = defaultdict(dict)
    for row in snapshot["items"]:
        if not isinstance(row, Mapping) or not isinstance(key := row.get("project"), str) or key not in project_ids:
            continue
        record = row.get("id")
        if (uri := typed_record_uri(record)) is None:
            continue
        members[key][record] = uri
        records[uri][key] = row
    admission = CohortAdmission(members)
    refs_by_scope = {key: set(rows.values()) for key, rows in members.items()}
    edges = {}
    for ident, rows in sorted(records.items()):
        node = _typed_record_node(rows, project_ids, admission, refs_by_scope)
        for edge in _typed_record_edges(node, rows, projects, project_ids, selectors, admission):
            edges[edge["@id"]] = edge
        if ident in scope_nodes:
            scope = scope_nodes[ident]
            fields = {**node["pl:fields"], **scope["pl:fields"]}
            node.update(scope)
            node["pl:fields"] = fields
        scope_nodes[ident] = node
    graph = [*scope_nodes.values(), *edges.values(), *_typed_changes(snapshot["feed"], project_ids),
             *_ontology_nodes((projects[key] for key in project_ids), project_ids, typed=True)]
    return _domain_document(snapshot, graph, typed=True)


# Boundary for the projects-as-nodes migration.  A future implementation can
# satisfy this protocol from typed scope-node/list calls and leave every UI
# graph/compiler/renderer consumer unchanged.
class ScopeAdapter:
    """Adapter contract used by a graph projection.

    The legacy implementation above derives immutable IDs from display names.
    The cutover adapter must instead list typed ``pl:Project`` nodes, resolve
    their canonical IDs/slugs, and return membership edges whose ``home``
    property is authoritative.  It must not probe names or send writes.
    """

    name = "legacy"

    def project_nodes(self, snapshot: Mapping[str, Any]) -> list[dict[str, Any]]:
        return [legacy_project_node(str(p["name"]), p) for p in snapshot.get("projects") or [] if p.get("name")]

    def scope_for_item(self, item: Mapping[str, Any], project_id: str) -> dict[str, Any]:
        return {"@id": project_id}
