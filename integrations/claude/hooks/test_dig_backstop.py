"""Tests for the dig backstop (Stop hook) in recall-session-start.py.

The hook filename has a hyphen, so it is loaded by path rather than imported.
Run: python3 integrations/claude/hooks/test_dig_backstop.py
"""
import importlib.util
import json
import os
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

HOOK = Path(__file__).with_name("recall-session-start.py")


def load_hook(state_dir):
    spec = importlib.util.spec_from_file_location("recall_hook_under_test", HOOK)
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    mod.STATE_DIR = state_dir  # redirect state off the real ~/.recall
    return mod


def _cli_read():
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "name": "Bash", "input": {"command": 'recall compile "x"'}}]}})


def _mcp_read():
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "name": "mcp__recall__recall_compile", "input": {"task": "x"}}]}})


def _impact_read(root="aabbccdd"):
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "tool_use", "name": "Bash", "input": {"command": f"recall impact {root}"}}]}})


def _prose_mention():
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "text", "text": "I will run recall compile in a moment"}]}})


def _noise():
    return json.dumps({"type": "user", "message": {"content": "hello"}})


def _convo(text):
    return json.dumps({"type": "assistant", "message": {"content": [
        {"type": "text", "text": text}]}})


class DigBackstopTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.h = load_hook(os.path.join(self.tmp, "dig_pending"))
        self.h.TURN_STATE_DIR = os.path.join(self.tmp, "turn_state")
        self.tpath = os.path.join(self.tmp, "transcript.jsonl")

    def _write(self, lines):
        with open(self.tpath, "w", encoding="utf-8") as f:
            for ln in lines:
                f.write(ln + "\n")

    def _data(self, **extra):
        d = {"session_id": "sess-1", "transcript_path": self.tpath}
        d.update(extra)
        return d

    # --- did_dig: a real read counts, a prose mention does not ---
    def test_did_dig_finds_cli_read(self):
        self._write([_noise(), _cli_read()])
        self.assertTrue(self.h.did_dig(self.tpath, 0))

    def test_did_dig_finds_mcp_read(self):
        self._write([_noise(), _mcp_read()])
        self.assertTrue(self.h.did_dig(self.tpath, 0))

    def test_did_dig_ignores_prose_mention(self):
        self._write([_noise(), _prose_mention()])
        self.assertFalse(self.h.did_dig(self.tpath, 0))

    def test_did_dig_respects_from_line(self):
        # a read that happened before the turn boundary must not count
        self._write([_cli_read(), _prose_mention()])
        self.assertFalse(self.h.did_dig(self.tpath, 1))

    def test_did_dig_failopen_on_missing_file(self):
        self.assertTrue(self.h.did_dig(os.path.join(self.tmp, "nope"), 0))

    # --- stop_backstop: block only when flagged, not dug, AND the response
    #     actually engaged the flagged cell ---
    def test_blocks_when_flagged_not_dug_and_response_engages(self):
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), [{"id": "aabbccdd", "title": "cache ttl is 60 seconds"}])
        self.assertTrue(os.path.exists(self.h._state_path("sess-1")))
        # the response propagates the flagged cell's claim: it engaged it
        self._write([_noise(), _noise(), _convo("the cache ttl is 60 seconds, so we cache aggressively")])
        reason = self.h.stop_backstop(self._data())
        self.assertIn("DIG REQUIRED", reason)
        self.assertIn("aabbccdd", reason)

    def test_allows_when_flagged_but_response_does_not_engage(self):
        # Conversational turn: a stale cell was flagged in the index, but the
        # response never touched it (no read, no content overlap). Must NOT block.
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), [{"id": "aabbccdd", "title": "cache ttl is 60 seconds"}])
        self._write([_noise(), _noise(), _convo("ha yeah, the mascot looks like Einstein")])
        self.assertEqual(self.h.stop_backstop(self._data()), "")

    def test_engage_by_id_substring(self):
        # If the response names the flagged id, that counts as engaging it.
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), [{"id": "aabbccdd", "title": "unrelated title here"}])
        self._write([_noise(), _noise(), _convo("acting on cell aabbccdd now")])
        self.assertIn("DIG REQUIRED", self.h.stop_backstop(self._data()))

    def test_single_shot_consumes_obligation(self):
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), [{"id": "aabbccdd", "title": "cache ttl is 60 seconds"}])
        self._write([_noise(), _noise(), _convo("the cache ttl is 60 seconds")])
        self.h.stop_backstop(self._data())            # blocks and consumes
        self.assertFalse(os.path.exists(self.h._state_path("sess-1")))
        self.assertEqual(self.h.stop_backstop(self._data()), "")  # nothing left

    def test_allows_when_dug(self):
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), ["aabbccdd"])
        self._write([_noise(), _noise(), _cli_read()])
        self.assertEqual(self.h.stop_backstop(self._data()), "")

    def test_generic_read_does_not_satisfy_downstream_impact_check(self):
        data = self._data(turn_id="impact-turn")
        self._write([_noise(), _noise()])
        self.h.start_turn_state(data)
        self.h.write_pending_dig(data, [{
            "id": "aabbccdd",
            "title": "cache ttl is 60 seconds",
            "downstream": [{"id": "deadbeef", "title": "edge cache integration", "via": "depends_on", "depth": 1}],
        }])
        self.h.record_tool_evidence({
            **data,
            "tool_name": "Bash",
            "tool_input": {"command": 'recall compile "cache"'},
            "tool_response": {"exit_code": 0},
        })
        reason = self.h._dig_reason({**data, "last_assistant_message": "the cache ttl is 60 seconds"})
        self.assertIn("IMPACT CHECK REQUIRED", reason)
        self.assertIn("deadbeef", reason)

    def test_targeted_impact_read_satisfies_dig_and_impact(self):
        data = self._data(turn_id="impact-turn")
        self._write([_noise(), _noise()])
        self.h.start_turn_state(data)
        self.h.write_pending_dig(data, [{
            "id": "aabbccdd",
            "title": "cache ttl is 60 seconds",
            "attached": [{"id": "deadbeef", "title": "C++ bridge", "via": "shared_source_ref", "depth": 1}],
        }])
        self.h.record_tool_evidence({
            **data,
            "tool_name": "Bash",
            "tool_input": {"command": "recall impact aabbccdd"},
            "tool_response": {"exit_code": 0},
        })
        self.assertTrue(self.h._turn_has(data, ".dig"))
        self.assertTrue(self.h._turn_has(data, ".impact"))
        self.assertEqual(self.h._dig_reason({**data, "last_assistant_message": "the cache ttl is 60 seconds"}), "")

    def test_wrong_impact_root_does_not_satisfy_targeted_check(self):
        data = self._data(turn_id="impact-turn")
        self._write([_noise(), _noise()])
        self.h.start_turn_state(data)
        self.h.write_pending_dig(data, [{
            "id": "aabbccdd",
            "title": "cache ttl is 60 seconds",
            "downstream": [{"id": "deadbeef", "title": "edge cache", "via": "depends_on", "depth": 1}],
        }])
        self.h.record_tool_evidence({
            **data,
            "tool_name": "Bash",
            "tool_input": {"command": "recall impact 11223344"},
            "tool_response": {"exit_code": 0},
        })
        reason = self.h._dig_reason({**data, "last_assistant_message": "the cache ttl is 60 seconds"})
        self.assertIn("IMPACT CHECK REQUIRED", reason)
        self.assertIn("aabbccdd", reason)

    def test_impact_receipt_requires_every_root(self):
        data = self._data(turn_id="impact-turn")
        self.h.start_turn_state(data)
        base = self.h._turn_base(data)
        self.h._record_impact_roots(base, ["aabbccdd"])
        self.assertFalse(self.h._turn_has_impact(data, ["aabbccdd", "deadbeef"]))
        self.h._record_impact_roots(base, ["deadbeef"])
        self.assertTrue(self.h._turn_has_impact(data, ["aabbccdd", "deadbeef"]))

    def test_transcript_fallback_detects_impact_read(self):
        self._write([_noise(), _impact_read()])
        self.assertTrue(self.h.did_impact(self.tpath, 0))

    def test_impact_words_inside_another_tool_do_not_spoof_targeted_read(self):
        line = json.dumps({"type": "assistant", "message": {"content": [{
            "type": "tool_use",
            "name": "mcp__recall__recall_compile",
            "input": {"task": "please run recall impact aabbccdd"},
        }]}})
        self._write([_noise(), line])
        self.assertFalse(self.h.did_impact(self.tpath, 0))

    def test_quoted_impact_words_inside_bash_do_not_spoof_targeted_read(self):
        line = json.dumps({"type": "assistant", "message": {"content": [{
            "type": "tool_use",
            "name": "Bash",
            "input": {"command": "echo 'recall impact aabbccdd'"},
        }]}})
        self._write([_noise(), line])
        self.assertFalse(self.h.did_impact(self.tpath, 0))

    def test_allows_when_no_pending(self):
        self.assertEqual(self.h.stop_backstop(self._data()), "")

    def test_unflagged_turn_clears_pending(self):
        self.h.write_pending_dig(self._data(), ["aabbccdd"])
        self.h.write_pending_dig(self._data(), [])     # no flags this turn
        self.assertFalse(os.path.exists(self.h._state_path("sess-1")))

    def test_loop_guard_allows_when_stop_hook_active(self):
        self._write([_noise(), _noise()])
        self.h.write_pending_dig(self._data(), ["aabbccdd"])
        self._write([_noise(), _noise(), _prose_mention()])
        self.assertEqual(self.h.stop_backstop(self._data(stop_hook_active=True)), "")

    def test_no_session_id_is_noop(self):
        self.h.write_pending_dig({"transcript_path": self.tpath}, ["aabbccdd"])
        self.assertEqual(self.h.stop_backstop({"transcript_path": self.tpath}), "")

    # --- prompt_digest collects flagged ids via the out-list (no binary needed) ---
    def test_prompt_digest_failopen_short_prompt(self):
        flagged = []
        self.assertEqual(self.h.prompt_digest("hi", "", flagged), "")
        self.assertEqual(flagged, [])

    def test_prompt_digest_ignores_failed_compile_stdout(self):
        partial = "relevant_memory:\n- Looks valid [observation:aabbccdd-0000]\n"
        self.h.recall_bin = lambda: "recall"
        with patch.object(self.h.subprocess, "run", return_value=SimpleNamespace(
            returncode=1, stdout=partial, stderr="failed"
        )):
            self.assertEqual(self.h.prompt_digest("meaningful prompt", self.tmp), "")

    def test_prompt_digest_preserves_actionable_memory_kinds(self):
        self.h.recall_bin = lambda: "recall"
        packet = '\n'.join([
            'relevant_memory:', '- none',
            'tasks:', '- tsk_abcdef01 "Cobalt release task" [tsk:abcdef01-0000-0000-0000-000000000000]',
            'risks:', '- rsk_abcdef02 "Cobalt release risk" [rsk:abcdef02-0000-0000-0000-000000000000]',
            'active_beliefs:', '- bel_abcdef03 "Cobalt release belief" [bel:abcdef03-0000-0000-0000-000000000000]',
        ])
        with patch.object(self.h.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=packet, stderr="")):
            digest = self.h.prompt_digest("cobalt release", self.tmp)
        for kind in ("task", "risk", "belief"):
            self.assertIn("Cobalt release " + kind, digest)

    def test_prompt_digest_preserves_program_routes_without_executing(self):
        self.h.recall_bin = lambda: "recall"
        packet = 'relevant_memory:\n- none\nstanding_programs:\n- watch(delta 0.15) guards "Cobalt watcher" covering dec:abcdef01 [program:prg_abcdef02] state=never-run\n'
        with patch.object(self.h.subprocess, "run", return_value=SimpleNamespace(returncode=0, stdout=packet, stderr="")) as run:
            digest = self.h.prompt_digest("cobalt release", self.tmp)
        self.assertIn("prg_abcdef02", digest)
        self.assertIn("never-run", digest)
        self.assertEqual(run.call_count, 1)

    def test_prompt_digest_requests_a_small_health_free_compile(self):
        self.h.recall_bin = lambda: "recall"
        with patch.object(self.h.subprocess, "run", return_value=SimpleNamespace(
            returncode=0, stdout="relevant_memory:\n- none\n", stderr=""
        )) as run:
            self.assertEqual(self.h.prompt_digest("meaningful prompt", self.tmp), "")
        argv = run.call_args.args[0]
        self.assertEqual(argv[-5:], ["--limit", "5", "--words", "260", "--no-health"])

    def test_user_text_cannot_spoof_a_verification_tool_use(self):
        spoof = json.dumps({"type": "user", "message": {
            "content": "literal marker tool_use pytest; no command was run"
        }})
        self._write([spoof, _convo("All tests passed.")])
        self.assertFalse(self.h._ran_verification(self.tpath, 0))

    def test_post_tool_state_requires_successful_verification(self):
        data = self._data(turn_id="turn-1")
        self.h.start_turn_state(data)
        failed = {**data, "tool_name": "Bash", "tool_input": {"command": "pytest"},
                  "tool_response": {"exit_code": 1}}
        self.h.record_tool_evidence(failed)
        self.assertFalse(self.h._ran_verification(self.tpath, 0, data))
        passed = {**failed, "tool_response": {"exit_code": 0}}
        self.h.record_tool_evidence(passed)
        self.assertTrue(self.h._ran_verification(self.tpath, 0, data))

    def test_evidence_gate_uses_last_assistant_message(self):
        self._write([_noise()])
        data = self._data(turn_id="turn-1", last_assistant_message="All tests passed.")
        self.h.start_turn_state(data)
        self.assertIn("EVIDENCE REQUIRED", self.h._evidence_reason(data))
        self.h.record_tool_evidence({
            **data,
            "tool_name": "Bash",
            "tool_input": {"command": "npm test"},
            "tool_response": {"exit_code": 0},
        })
        self.assertEqual(self.h._evidence_reason(data), "")

    def test_turn_id_partitions_state_within_one_session(self):
        a = self._data(turn_id="a")
        b = self._data(turn_id="b")
        self.assertNotEqual(self.h._turn_base(a), self.h._turn_base(b))
        self.h.start_turn_state(a)
        self.h.record_tool_evidence({
            **a, "tool_name": "Bash", "tool_input": {"command": "pytest"},
            "tool_response": {"exit_code": 0},
        })
        self.h.start_turn_state(b)
        self.assertTrue(self.h._turn_has(a, ".verify"))
        self.assertFalse(self.h._turn_has(b, ".verify"))

    # --- mini-index flagging must handle model-A graph-prefixed ids (home/union
    #     scope), not only bare ids (project scope) ---
    def test_mini_index_flags_graph_prefixed_ids(self):
        rel = ["- Cache TTL is sixty seconds [decision:home:1750a919-7592-4791-b144-d0f2280fd7c7]"]
        conflicts = [
            "Cache changed contradicts Cache TTL; severity=0.9 "
            "[contradicts:home:abcd0000-1111-2222-3333-444455556666->home:1750a919-7592-4791-b144-d0f2280fd7c7]"
        ]
        flagged = []
        out = self.h.build_mini_index(rel, conflicts, [], flagged)
        self.assertIn("[SUPERSEDED?]", out)
        self.assertIn("DIG REQUIRED", out)
        self.assertEqual([f["id"] for f in flagged], ["1750a919"])

    # --- the dig state title must be the quoted cell title, not the whole v5
    #     score-notation row: every v5 row carries the notation words (review,
    #     score, ...), so storing the raw row would let the stop gate engage on
    #     almost any substantive reply ---
    def test_mini_index_extracts_quoted_title_for_dig_state(self):
        rel = [
            '- ^obs_c0e2 "Unicode café observation" conf(0.5!) eff(0.5) curr(1) sal(0.5) '
            "annexed(0) locked(0) pinned(0) review(0) bg(1) [out:0 programs:0] score(1.11) "
            "[obs:c0e296f7-0000-1111-2222-333344445555]"
        ]
        stale = ["Unicode café observation: stale [stale:c0e296f7-0000-1111-2222-333344445555]"]
        flagged = []
        out = self.h.build_mini_index(rel, [], stale, flagged)
        self.assertEqual(flagged, [{"id": "c0e296f7", "title": "Unicode café observation"}])
        self.assertIn('^obs_c0e2 "Unicode café observation"', out)
        self.assertNotIn("conf(", out)
        self.assertNotIn("eff(", out)
        self.assertNotIn("curr(", out)
        self.assertNotIn("sal(", out)
        self.assertNotIn("score(", out)
        # a reply sharing only notation words with the row must not engage it
        self.assertFalse(self.h.response_engages(
            "I will review the score of the basketball game tonight.",
            ["c0e296f7"], [f["title"] for f in flagged]))

    def test_current_row_omits_global_tripwire_counts_and_explanatory_footer(self):
        rel = [
            '- dec_abcd "Current cache policy" conf(1!) eff(0.7) curr(1) sal(0.5) '
            '[dec:abcdef12-0000-1111-2222-333344445555]'
        ]
        out = self.h.build_mini_index(
            rel,
            ["Unshown conflict concerns another cell"],
            ["Unshown stale cell"],
        )
        self.assertIn('dec_abcd "Current cache policy"', out)
        self.assertNotIn("tripwires elsewhere", out)
        self.assertNotIn("This is awareness", out)

    def test_mini_index_flags_bare_ids(self):
        rel = ["- Cache TTL is sixty seconds [decision:1750a919-7592-4791-b144-d0f2280fd7c7]"]
        stale = ["Cache TTL note: stale; severity=0.5 [stale:1750a919-7592-4791-b144-d0f2280fd7c7]"]
        flagged = []
        out = self.h.build_mini_index(rel, [], stale, flagged)
        self.assertIn("[STALE]", out)
        self.assertEqual([f["id"] for f in flagged], ["1750a919"])

    def test_impact_notice_names_downstream_targets_and_command(self):
        notice = self.h._impact_notice([{
            "id": "aabbccdd",
            "downstream": [{"id": "deadbeef", "title": "Rust wrapper", "via": "depends_on", "depth": 1}],
            "attached": [{"id": "feedface", "title": "CUDA bridge", "via": "hyperedge", "depth": 1}],
        }])
        self.assertIn("IMPACT CHECK REQUIRED", notice)
        self.assertIn("deadbeef", notice)
        self.assertIn("feedface", notice)
        self.assertIn("recall impact aabbccdd", notice)


class SessionGitSyncTest(unittest.TestCase):
    """SessionStart runs `recall git auto` in the session folder, fail-open."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.h = load_hook(os.path.join(self.tmp, "dig_pending"))
        self.log = os.path.join(self.tmp, "calls.log")
        self.fake = os.path.join(self.tmp, "recall")

    def _fake(self, exit_code=0):
        with open(self.fake, "w") as f:
            f.write("#!/bin/sh\n")
            f.write(f'echo "$PWD|$*" >> "{self.log}"\n')
            f.write(f"exit {exit_code}\n")
        os.chmod(self.fake, 0o755)

    def _calls(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [line.strip() for line in f if line.strip()]

    @unittest.skipIf(os.name == "nt", "the fake recall binary is a POSIX shell script")
    def test_runs_git_auto_in_the_session_folder(self):
        self._fake()
        folder = os.path.realpath(tempfile.mkdtemp())
        with patch.object(self.h, "recall_bin", return_value=self.fake):
            self.h.session_git_sync(folder)
        self.assertEqual(self._calls(), [f"{folder}|git auto"])

    @unittest.skipIf(os.name == "nt", "the fake recall binary is a POSIX shell script")
    def test_failure_never_raises(self):
        self._fake(exit_code=3)
        with patch.object(self.h, "recall_bin", return_value=self.fake):
            self.h.session_git_sync(os.path.realpath(tempfile.mkdtemp()))
        self.assertEqual(len(self._calls()), 1)

    def test_missing_folder_or_binary_is_skipped(self):
        self._fake()
        with patch.object(self.h, "recall_bin", return_value=self.fake):
            self.h.session_git_sync(os.path.join(self.tmp, "gone"))
            self.h.session_git_sync("")
        with patch.object(self.h, "recall_bin", return_value=None):
            self.h.session_git_sync(self.tmp)
        self.assertEqual(self._calls(), [])

    def test_opt_out_env_skips(self):
        self._fake()
        with patch.object(self.h, "recall_bin", return_value=self.fake), patch.dict(os.environ, {"RECALL_GIT_SYNC_AUTO": "0"}):
            self.h.session_git_sync(self.tmp)
        self.assertEqual(self._calls(), [])


if __name__ == "__main__":
    unittest.main(verbosity=2)
