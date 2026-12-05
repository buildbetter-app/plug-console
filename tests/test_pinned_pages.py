"""Pin every record and effective-blocker page to one Plug incarnation and revision."""

import unittest
from unittest.mock import call, patch

from tests.test_invariants import load_server


server = load_server()
PIN = {"incarnation": "test-ledger", "revision": 1}
RECORD = {"id": "task-1", "revision": 1}
BLOCKED = {"bead": {"id": "task-1"}, "blockedBy": [{"id": "task-2"}],
           "blockedByCount": 2, "hiddenBlockers": 1}
READS = [
    ("history.query", server.fetch_records, RECORD, 50),
    ("bead.blocked", server.fetch_blocked, BLOCKED, 20),
]


class PinnedPageTests(unittest.TestCase):
    def test_matched_pages_use_the_wire_protocol_for_each_method(self):
        for method, fetch, row, _ in READS:
            with self.subTest(method=method):
                first = {"items": [row], "asOf": dict(PIN), "nextCursor": "page-two"}
                last = {"items": [], "asOf": dict(PIN)}
                params = {"limit": 1000}
                if method == "history.query":
                    params["asOf"] = PIN
                    expected = [RECORD]
                else:
                    expected = {"task-1": {"by": ["task-2"], "count": 2, "hidden": 1}}
                with patch.object(server, "rpc", side_effect=[first, last]) as rpc:
                    self.assertEqual(fetch("west", PIN), expected)
                self.assertEqual(rpc.call_args_list, [call(method, params, project="west"),
                                 call(method, {**params, "cursor": "page-two"}, project="west")])

    def test_rejects_invalid_pins_on_any_page_including_empty_pages(self):
        # Using revision 1 catches code that would accept JSON true as the same revision.
        bad_pins = [
            {}, {"asOf": None}, {"asOf": {"incarnation": "test-ledger"}},
            {"asOf": {"revision": 1}}, {"asOf": {**PIN, "revision": True}},
            {"asOf": {**PIN, "revision": 2}}, {"asOf": {**PIN, "incarnation": "other-ledger"}},
            {"asOf": {**PIN, "incarnation": True}},
        ]
        for method, fetch, row, _ in READS:
            for bad in bad_pins:
                for page_index in (0, 1):
                    for items in ([], [row]):
                        with self.subTest(method=method, bad=bad, index=page_index, empty=not items):
                            good = {"asOf": PIN, "items": [row], "nextCursor": "page-two"}
                            pages = [good] * page_index + [{**bad, "items": items}]
                            with patch.object(server, "rpc", side_effect=pages) as rpc:
                                with self.assertRaises(server.PlugError) as error:
                                    fetch("west", PIN)
                            self.assertEqual(error.exception.code, "snapshot_mismatch")
                            self.assertEqual(rpc.call_count, len(pages))

    def test_missing_item_list_is_unknown_even_with_a_matching_pin(self):
        for method, fetch, _, _ in READS:
            with self.subTest(method=method), patch.object(server, "rpc", return_value={"asOf": PIN}):
                with self.assertRaises(server.PlugError) as error:
                    fetch("west", PIN)
                self.assertEqual(error.exception.code, "bad_response")

    def test_page_budgets_accept_a_complete_last_page_and_reject_truncation(self):
        for method, fetch, _, budget in READS:
            for has_more in (True, False):
                with self.subTest(method=method, budget=budget, has_more=has_more):
                    pages = [{"asOf": PIN, "items": [], "nextCursor": str(i + 1)} for i in range(budget)]
                    if not has_more:
                        del pages[-1]["nextCursor"]
                    with patch.object(server, "rpc", side_effect=pages) as rpc:
                        if has_more:
                            with self.assertRaises(server.PlugError) as error:
                                fetch("west", PIN)
                            self.assertEqual(error.exception.code, "page_budget")
                        else:
                            self.assertEqual(fetch("west", PIN), [] if method == "history.query" else {})
                    self.assertEqual(rpc.call_count, budget)


class HeadProbeTests(unittest.TestCase):
    def test_a_valid_requested_pin_is_sent_and_confirmed(self):
        with patch.object(server, "rpc", return_value={"asOf": dict(PIN), "items": [RECORD]}) as rpc:
            self.assertEqual(server.head_probe("west", PIN), (PIN, 1, True))
        method, params = rpc.call_args.args
        self.assertEqual((method, params["asOf"], rpc.call_args.kwargs), ("view.run", PIN, {"project": "west"}))

    def test_unknown_or_mistyped_head_cannot_establish_a_pin(self):
        for pin in (None, {}, {"revision": 1}, {"incarnation": "test-ledger"}, {**PIN, "revision": True},
                    {**PIN, "incarnation": True}, {**PIN, "incarnation": ""}):
            with self.subTest(pin=pin), patch.object(server, "rpc", return_value={"asOf": pin, "items": []}):
                with self.assertRaises(server.PlugError):
                    server.head_probe("west")

    def test_head_rejects_valid_but_different_reply_to_a_pinned_request(self):
        for other in ({**PIN, "revision": 2}, {**PIN, "incarnation": "replacement"}):
            with self.subTest(other=other), patch.object(server, "rpc", return_value={"asOf": other, "items": []}):
                with self.assertRaises(server.PlugError):
                    server.head_probe("west", PIN)
