import unittest
from unittest.mock import patch

from tests.test_invariants import server


class FormatGCatalogTests(unittest.TestCase):
    def setUp(self):
        store = server.Store()
        store.contract_mode = 'legacy'  # Format-G genesis also supports the non-node transport
        store.hello = {'serverVersion': server.ontology_catalog.VERSION, 'incarnation': 'test'}
        self.store = store
        self.enterContext(patch.object(server, 'store', store))
        self.enterContext(patch.object(server, 'adapter', server.LegacyPlugAdapter()))
        self.exchange = self.enterContext(patch.object(server, '_rpc_exchange', side_effect=self.respond))
        self.enterContext(patch.object(server, '_read_credential', return_value=(None, None, None)))

    def respond(self, method, params, timeout, token):
        self.assertEqual(method, 'ontology.get')
        doc = {'format': 'plug.ontology/2', 'statuses': {}, 'workflows': {}, 'guards': {'done': {'op':'permission'}},
               'types': {'case': {'name': 'Case', 'workflow': 'w', 'fields': {
                   'tag': {'type':'string', 'default':'internal default', 'write':'immutable'}}}},
               'compatibility': {'private': 1}, 'validating_pre': {'internal': {}}}
        return {'target': params['target'], 'drifted': False, 'envelopeJson': doc, 'revision': 12}

    def test_base_and_scope_are_explicit_and_expose_only_display_declarations(self):
        for query, target in [({}, {'kind':'base'}), ({'type':['team'], 'id':['a/b']},
                                                      {'kind':'scope','scope':{'type':'team','id':'a/b'}})]:
            out = server.browser_ontology(query)
            self.assertEqual(self.exchange.call_args.args[1], {'target':target})
            self.assertEqual(out['target'], target)
            self.assertEqual(out['catalog']['types']['case']['fields']['tag'], {'type':'string', 'write':'immutable'})
            self.assertNotIn('compatibility', out['catalog'])
            self.assertNotIn('validating_pre', out['catalog'])

    def test_marked_transport_keeps_its_admission_selector_on_base_and_overlay(self):
        self.store.contract_mode = 'typed'
        self.store.inventory = {'team/one': 'One'}
        with patch.object(server, 'adapter', server.TypedPlugAdapter()):
            for query, key in [({}, 'one'), ({'type':['team'], 'id':['two']}, 'two')]:
                out = server.browser_ontology(query)
                meta = {'scope':{'type':'team', 'id':key}}
                self.assertEqual(self.exchange.call_args.args[1], {'target':out['target'], '_meta':meta})
                self.assertEqual(out['target']['kind'], 'scope' if query else 'base')

    def test_bad_or_drifted_responses_do_not_become_base(self):
        for query in [{'type':['bad']}, {'type':['a','b'],'id':['id']}, {'type':['team'],'id':['']}, {'project':['a']}]:
            with self.assertRaises(server.PlugError):
                server.browser_ontology(query)
        self.exchange.assert_not_called()
        for bad in [{'target':{'kind':'scope'}}, {'drifted':True}, {'envelopeJson':{'format':'plug.ontology/1'}}]:
            self.exchange.side_effect = lambda *args: {**self.respond(*args), **bad}
            with self.assertRaises(server.PlugError):
                server.browser_ontology({})

    def test_scope_denial_does_not_fall_back_to_base(self):
        self.exchange.side_effect = server.PlugError('forbidden', 'Scope unavailable')
        with self.assertRaisesRegex(server.PlugError, 'Scope unavailable'):
            server.browser_ontology({'type': ['team'], 'id': ['private']})
        self.assertEqual(self.exchange.call_count, 1)
        self.assertEqual(self.exchange.call_args.args[1]['target']['kind'], 'scope')

    def test_nested_field_constraints_preserve_the_same_projection_boundary(self):
        projected = server.ontology_catalog.field_schema({
            'type': 'list', 'max_items': 5, 'items': {'type': 'object', 'properties': {
                'stage': {'type': 'enum', 'values': ['open', 'done'], 'default': 'open', 'owner': 'internal'},
            }},
        })
        self.assertEqual(projected, {'type': 'list', 'max_items': 5, 'items': {'type': 'object', 'properties': {
            'stage': {'type': 'enum', 'values': ['open', 'done']},
        }}})
