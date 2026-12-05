"""Dependency-free runner for the fixture checks.

The same checks are exposed as pytest functions in test_fixtures.py, but this
script keeps the repository verifiable on the standard-library-only runtime
used by the console.
"""

from test_fixtures import (
    test_fixture_data_uses_typed_ids_and_scope_edges,
    test_incident_ontology_has_enum_and_team_scope_type,
    test_ui_fixture_contains_list_board_and_added_navigation,
)


for check in (
    test_incident_ontology_has_enum_and_team_scope_type,
    test_fixture_data_uses_typed_ids_and_scope_edges,
    test_ui_fixture_contains_list_board_and_added_navigation,
):
    check()
    print(f"PASS {check.__name__}")
