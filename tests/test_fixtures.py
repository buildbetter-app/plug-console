"""Shape checks for the non-Plug Incident/Team generality fixture."""

import json
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]


def load(name):
    with (ROOT / "fixtures" / name).open() as f:
        return json.load(f)


def test_incident_ontology_has_enum_and_team_scope_type():
    ontology = load("ontology.jsonld")
    types = {item["@id"]: item for item in ontology["pl:types"]}
    assert "pl:Incident" in types
    assert "pl:Team" in types
    severity = types["pl:Incident"]["pl:fields"]["severity"]
    assert severity["pl:datatype"] == "pl:enum"
    assert severity["pl:values"] == ["low", "high", "critical"]


def test_fixture_data_uses_typed_ids_and_scope_edges():
    data = load("data.jsonld")
    nodes = data["@graph"]
    ids = {node["@id"] for node in nodes}
    incidents = [node for node in nodes if node["@type"] == "pl:Incident"]
    assert len(incidents) == 3
    assert all(node["@id"].startswith("pl:incident/") for node in incidents)
    scope_edges = [node for node in nodes if node.get("pl:relation") == "scope"]
    assert len(scope_edges) == 3
    assert all(edge["pl:source"]["@id"] in ids for edge in scope_edges)
    assert all(edge["pl:target"]["@id"] in ids for edge in scope_edges)


def test_ui_fixture_contains_list_board_and_added_navigation():
    ui = load("ui-alternate.jsonld")
    graph = ui["@graph"]
    views = {view["@id"]: view for view in graph if view.get("@type") == "ui:View"}
    assert views["ui:view/incidents"]["ui:layout"] == "ui:list"
    assert views["ui:view/incident-board"]["ui:layout"] == "ui:board"
    nav = {item["ui:title"] for item in graph if item.get("@type") == "ui:NavItem"}
    assert nav == {"Incidents", "Teams"}

