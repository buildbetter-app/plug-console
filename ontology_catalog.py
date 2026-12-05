"""Browser projection of the effective Format-G catalog returned by ontology.get."""

VERSION = "0.1.0+edition-G.profile-G"


def field_schema(field):
    keys = ("type", "write", "required", "nullable", "target_types", "many", "values",
            "minimum", "maximum", "null_normalization", "max_scalars", "max_items", "max_bytes", "unique", "pattern")
    result = {key: field[key] for key in keys if key in field}
    if "items" in field:
        result["items"] = field_schema(field["items"])
    if "properties" in field:
        result["properties"] = {key: field_schema(spec) for key, spec in field["properties"].items()}
    return result


def project_catalog(doc):
    # Expose the language of the schema. Field defaults, validator/plugin
    # configuration and predecessor compatibility seals stay on the server.
    sections = {
        "types": ("name", "workflow", "ready_order", "archived"),
        "statuses": ("name", "archived"),
        "workflows": ("statuses", "initial", "state_sets", "target_guards", "creation", "ready_order", "archived"),
        "edge_kinds": ("name", "source_types", "target_types", "target_arms", "hierarchy", "acyclic",
                       "pair_unique", "on_delete", "satisfaction", "propagation", "archived"),
        "scope_types": ("node_type", "active", "archived"),
        "scope_relations": ("edge_kind", "directed", "source_types", "target_scope_types", "membership", "archived"),
        "queues": ("candidate_types", "scope", "predicate", "consumers", "order"),
    }
    out = {"format": doc["format"], "guards": doc.get("guards", {})}
    for section, keys in sections.items():
        out[section] = {name: {k: spec[k] for k in keys if k in spec}
                        for name, spec in doc.get(section, {}).items()}
    for name, spec in doc["types"].items():
        out["types"][name]["fields"] = {key: field_schema(f) for key, f in spec.get("fields", {}).items()}
    for name, spec in doc["workflows"].items():
        out["workflows"][name]["actions"] = {
            action: {k: rule[k] for k in ("from", "targets", "default", "guards", "effects") if k in rule}
            for action, rule in spec.get("actions", {}).items()}
    return out
