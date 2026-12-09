"""Subprocess tests for the packaged Claude session hook.

Drives integrations/claude/hooks/recall-session-start.py the way Claude Code
does: stdin JSON, mode flags, and a `recall` binary on PATH. Everything runs
against a temp HOME and RECALL_HOME; no real user state is touched.
"""
from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


ROOT = Path(__file__).resolve().parents[2]
HOOK = ROOT / "integrations" / "claude" / "hooks" / "recall-session-start.py"
CLI = ROOT / "dist" / "cli.js"

# A stale fixture must have an elapsed deadline. Merely scheduling a future
# review is not a reason to interrupt the agent or arm a dig obligation.
STALE_REVERIFY = "2000-01-01T00:00:00Z"


def scrubbed_env(**extra: str) -> dict[str, str]:
    env = {k: v for k, v in os.environ.items() if k not in {"RECALL_DB", "RECALL_HOME", "RECALL_CLI"}}
    env.update(extra)
    return env


def admit(db: str, proposal: dict) -> dict:
    proc = subprocess.run(
        ["node", str(CLI), "admit", "--json", "-", "--db", db],
        cwd=ROOT,
        env=scrubbed_env(),
        text=True,
        capture_output=True,
        input=json.dumps(proposal),
        check=False,
    )
    if proc.returncode != 0:
        raise AssertionError(f"admit failed: {proc.stderr or proc.stdout}")
    return json.loads(proc.stdout)["cell"]


def write_shim(path: Path, body: str) -> None:
    path.write_text(body, encoding="utf-8")
    path.chmod(0o755)


def noise_line() -> str:
    return json.dumps({"type": "user", "message": {"content": "hello"}})


def assistant_line(text: str) -> str:
    return json.dumps(
        {"type": "assistant", "message": {"content": [{"type": "text", "text": text}]}}
    )


@unittest.skipUnless(CLI.exists(), "dist/cli.js is not built")
class SessionHookTests(unittest.TestCase):
    tmp: tempfile.TemporaryDirectory
    base: Path
    home: Path
    recall_home: Path
    work: Path
    bin_dir: Path
    nodiff_dir: Path
    cell_plain: dict
    cell_stale: dict
    cell_downstream: dict
    cell_noise: dict
    cell_procedural_noise: list[dict]

    @classmethod
    def setUpClass(cls) -> None:
        super().setUpClass()
        cls.tmp = tempfile.TemporaryDirectory()
        cls.base = Path(cls.tmp.name)
        cls.home = cls.base / "home"
        cls.home.mkdir()
        cls.recall_home = cls.base / "rhome"
        (cls.recall_home / "db").mkdir(parents=True)
        cls.work = cls.base / "work"
        cls.work.mkdir()

        db = str(cls.recall_home / "db" / "home.sqlite3")
        cls.cell_plain = admit(
            db,
            {
                "kind": "obs",
                "title": "Cache ttl sixty seconds on the edge tier",
                "body": "The cache ttl is sixty seconds for the edge tier.",
                "confidence": 0.8,
                "topics": ["cache"],
            },
        )
        cls.cell_stale = admit(
            db,
            {
                "kind": "obs",
                "title": "Retry budget capped at five attempts",
                "body": "Retries are capped at five attempts per request.",
                "confidence": 0.8,
                "topics": ["retry"],
                "reverifyAfter": STALE_REVERIFY,
            },
        )
        cls.cell_downstream = admit(
            db,
            {
                "kind": "tsk",
                "title": "Retry scheduler integration follows retry budget",
                "body": "The scheduler integration depends on the retry budget contract.",
                "confidence": 0.8,
                "topics": ["retry"],
                "edges": [{"relation": "depends_on", "target": cls.cell_stale["key"]}],
            },
        )
        cls.cell_future = admit(
            db,
            {
                "kind": "obs",
                "title": "Cobalt review schedule remains current",
                "body": "The next review is scheduled for the future.",
                "confidence": 0.8,
                "reverifyAfter": "2999-01-01T00:00:00Z",
            },
        )
        cls.cell_noise = admit(
            db,
            {
                "kind": "ver",
                "title": "Fresh rebuilt harness reached a 10 percent rough pass",
                "body": "Benchmark verification result for an unrelated harness.",
                "confidence": 0.8,
                "topics": ["benchmark"],
            },
        )
        cls.cell_procedural_noise = [
            admit(
                db,
                {
                    "kind": "ver",
                    "title": "Gate fix closes injection-suite finding",
                    "body": "The test output is resistant again.",
                    "confidence": 0.8,
                },
            ),
            admit(
                db,
                {
                    "kind": "ver",
                    "title": "Windows CI is green",
                    "body": "Test jobs completed with clean output.",
                    "confidence": 0.8,
                },
            ),
        ]

        cls.bin_dir = cls.base / "bin"
        cls.bin_dir.mkdir()
        write_shim(
            cls.bin_dir / "recall",
            f'#!/bin/sh\nexec node "{CLI}" "$@"\n',
        )
        cls.nodiff_dir = cls.base / "bin-nodiff"
        cls.nodiff_dir.mkdir()
        write_shim(
            cls.nodiff_dir / "recall",
            '#!/bin/sh\nif [ "$1" = "diff" ]; then\n'
            '  echo "unknown command: diff" >&2\n  exit 1\nfi\n'
            f'exec node "{CLI}" "$@"\n',
        )

    @classmethod
    def tearDownClass(cls) -> None:
        cls.tmp.cleanup()
        super().tearDownClass()

    def hook_env(self, bin_dir: Path | None = None) -> dict[str, str]:
        path = f"{bin_dir or self.bin_dir}{os.pathsep}{os.environ.get('PATH', '')}"
        # These cases exercise hook mechanics against memory seeded in the home
        # graph, so session-folder auto projects are off here; the auto case
        # has its own test with a separate RECALL_HOME.
        return scrubbed_env(
            HOME=str(self.home),
            RECALL_HOME=str(self.recall_home),
            PATH=path,
            RECALL_AUTO_PROJECT="0",
        )

    def run_hook(
        self,
        args: list[str],
        payload: dict,
        env: dict[str, str] | None = None,
    ) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [sys.executable, str(HOOK), *args],
            cwd=str(self.work),
            env=env or self.hook_env(),
            text=True,
            capture_output=True,
            input=json.dumps(payload),
            check=False,
            timeout=60,
        )

    def hook_context(self, proc: subprocess.CompletedProcess[str], event: str) -> str:
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        hso = out.get("hookSpecificOutput") or {}
        self.assertEqual(hso.get("hookEventName"), event, proc.stdout)
        return hso.get("additionalContext") or ""

    def state_path(self, session_id: str, turn_id: str = "") -> Path:
        key = session_id + ("\0" + turn_id if turn_id else "")
        digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
        return self.recall_home / ".dig_pending" / f"{digest}.json"

    def transcript(self, name: str, lines: list[str]) -> Path:
        path = self.base / name
        path.write_text("".join(line + "\n" for line in lines), encoding="utf-8")
        return path

    # --- (a) --prompt pushes a routing-only mini-index and short directive ---
    def test_prompt_mode_pushes_mini_index_with_prompt_directive(self) -> None:
        tpath = self.transcript("transcript-a.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "cache ttl sixty seconds on the edge tier",
                "session_id": "sess-a",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertIn("[Recall mini-index for THIS prompt", ctx)
        self.assertRegex(ctx, r"\[obs:(?:[a-z0-9_-]+:)*[0-9a-f]{8}[0-9a-f-]*\]")
        self.assertIn("Cache ttl sixty seconds", ctx)
        # This row itself is current. Unshown global tripwire counts and compile
        # score metadata must not leak into ambient precompile context.
        self.assertNotIn("DIG REQUIRED", ctx)
        self.assertIn("[Recall route only:", ctx)
        self.assertIn("this pointer is not evidence", ctx)
        self.assertNotIn("[Recall primer: this forward pass]", ctx)
        self.assertNotIn("tripwires elsewhere", ctx)
        self.assertNotIn("conf(", ctx)
        self.assertNotIn("eff(", ctx)
        self.assertNotIn("curr(", ctx)
        self.assertNotIn("sal(", ctx)

    def test_prompt_mode_suppresses_single_token_score_noise(self) -> None:
        tpath = self.transcript("transcript-relevance.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "make it 10/10",
                "session_id": "sess-relevance",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertNotIn("[Recall mini-index for THIS prompt", ctx)
        self.assertNotIn("Fresh rebuilt harness", ctx)

    def test_prompt_mode_suppresses_generic_procedural_overlap(self) -> None:
        tpath = self.transcript("transcript-procedural-relevance.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "test it out",
                "session_id": "sess-procedural-relevance",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertNotIn("[Recall mini-index for THIS prompt", ctx)
        self.assertNotIn("Gate fix closes", ctx)
        self.assertNotIn("Windows CI", ctx)

    def test_prompt_mode_suppresses_repeated_generic_procedural_request(self) -> None:
        tpath = self.transcript("transcript-procedural-again.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "test it again",
                "session_id": "sess-procedural-again",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertNotIn("[Recall mini-index for THIS prompt", ctx)
        self.assertNotIn("Gate fix closes", ctx)

    def test_prompt_mode_treats_using_recall_as_an_operating_instruction(self) -> None:
        tpath = self.transcript("transcript-using-recall.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "can you review using Recall",
                "session_id": "sess-using-recall",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertNotIn("[Recall mini-index for THIS prompt", ctx)
        self.assertNotIn("Fresh rebuilt harness", ctx)
        self.assertNotIn("Gate fix closes", ctx)

    # --- (b) a stale row is tagged and the dig obligation is recorded ---
    def test_future_review_date_does_not_arm_a_stale_dig_obligation(self) -> None:
        tpath = self.transcript("transcript-future.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "Cobalt review schedule",
                "session_id": "sess-future",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertIn("Cobalt review schedule", ctx)
        self.assertNotIn("[STALE]", ctx)
        self.assertNotIn("DIG REQUIRED", ctx)
        self.assertFalse(self.state_path("sess-future").exists())

    def test_prompt_mode_tags_stale_row_and_records_dig_state(self) -> None:
        tpath = self.transcript("transcript-b.jsonl", [noise_line(), noise_line()])
        proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "retry budget capped at five attempts",
                "session_id": "sess-b",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptSubmit")
        self.assertIn("[STALE]", ctx)
        self.assertIn("DIG REQUIRED", ctx)
        self.assertIn("IMPACT CHECK REQUIRED", ctx)
        self.assertIn(self.cell_downstream["key"][:8], ctx)
        state_file = self.state_path("sess-b")
        self.assertTrue(state_file.exists(), "dig state was not recorded under RECALL_HOME")
        state = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertIn(self.cell_stale["key"][:8], state.get("ids") or [])
        self.assertIn(self.cell_downstream["key"][:8], [row["id"] for row in state.get("impact") or []])
        self.assertEqual(state.get("from_line"), 2)

    # --- (c) --stop blocks when the reply names a flagged cell without reading it ---
    def test_stop_blocks_when_flagged_cell_named_but_not_read(self) -> None:
        id8 = self.cell_stale["key"][:8]
        tpath = self.transcript("transcript-c.jsonl", [noise_line(), noise_line()])
        prompt_proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "retry budget capped at five attempts",
                "session_id": "sess-c",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        self.assertEqual(prompt_proc.returncode, 0, prompt_proc.stderr)
        self.assertTrue(self.state_path("sess-c").exists())
        with open(tpath, "a", encoding="utf-8") as f:
            f.write(assistant_line(f"Working from cell {id8} on the retry budget.") + "\n")
        proc = self.run_hook(
            ["--stop"],
            {"session_id": "sess-c", "transcript_path": str(tpath)},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        out = json.loads(proc.stdout)
        self.assertEqual(out.get("decision"), "block", proc.stdout)
        self.assertIn(id8, out.get("reason") or "")
        self.assertIn("IMPACT CHECK REQUIRED", out.get("reason") or "")

    def test_post_tool_impact_read_clears_dependency_tripwire(self) -> None:
        id8 = self.cell_stale["key"][:8]
        tpath = self.transcript("transcript-impact.jsonl", [noise_line()])
        base = {
            "session_id": "sess-impact",
            "turn_id": "turn-impact",
            "transcript_path": str(tpath),
            "cwd": str(self.work),
        }
        prompt = self.run_hook(
            ["--prompt"],
            {**base, "prompt": "retry budget capped at five attempts"},
        )
        self.assertEqual(prompt.returncode, 0, prompt.stderr)
        tool = self.run_hook(
            ["--tool"],
            {
                **base,
                "tool_name": "Bash",
                "tool_input": {"command": f"recall impact {id8}"},
                "tool_response": {"exit_code": 0},
            },
        )
        self.assertEqual(tool.returncode, 0, tool.stderr)
        stop = self.run_hook(
            ["--stop"],
            {**base, "last_assistant_message": f"Working from retry budget cell {id8}."},
        )
        self.assertEqual(stop.returncode, 0, stop.stderr)
        self.assertEqual(stop.stdout, "")

    # --- (c2) the dig state title is the cell's quoted title, not the whole v5
    #     score-notation row, so a reply sharing only notation words (review,
    #     score) must not count as engaging the flagged cell ---
    def test_stop_allows_unrelated_reply_sharing_only_notation_tokens(self) -> None:
        tpath = self.transcript("transcript-c2.jsonl", [noise_line(), noise_line()])
        prompt_proc = self.run_hook(
            ["--prompt"],
            {
                "prompt": "retry budget capped at five attempts",
                "session_id": "sess-c2",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        self.assertEqual(prompt_proc.returncode, 0, prompt_proc.stderr)
        state_file = self.state_path("sess-c2")
        self.assertTrue(state_file.exists())
        state = json.loads(state_file.read_text(encoding="utf-8"))
        self.assertEqual(state.get("titles"), ["Retry budget capped at five attempts"])
        with open(tpath, "a", encoding="utf-8") as f:
            f.write(
                assistant_line("I will review the score of the basketball game tonight.") + "\n"
            )
        proc = self.run_hook(
            ["--stop"],
            {"session_id": "sess-c2", "transcript_path": str(tpath)},
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "")

    # --- (d) --stop loop guard: stop_hook_active exits silently ---
    def test_stop_loop_guard_is_silent(self) -> None:
        tpath = self.transcript("transcript-d.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--stop"],
            {
                "stop_hook_active": True,
                "session_id": "sess-d",
                "transcript_path": str(tpath),
            },
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)
        self.assertEqual(proc.stdout, "")

    # --- (e) SessionStart: directive plus the diff-verb activity summary ---
    def test_session_start_emits_directive_with_diff_summary(self) -> None:
        proc = self.run_hook([], {})
        ctx = self.hook_context(proc, "SessionStart")
        self.assertIn(
            "[Recall active memory is available. Consult it before trusting recollection.]",
            ctx,
        )
        self.assertIn("Recent graph activity (last 7d, graph-wide (global memory)):", ctx)
        self.assertIn("# Recall diff (graph-wide) since", ctx)

    def test_session_start_gives_the_session_folder_its_own_graph(self) -> None:
        fresh_home = self.base / "recall-home-auto"
        folder = self.base / "auto-session-folder"
        folder.mkdir(exist_ok=True)
        env = scrubbed_env(
            HOME=str(self.home),
            RECALL_HOME=str(fresh_home),
            PATH=f"{self.bin_dir}{os.pathsep}{os.environ.get('PATH', '')}",
        )
        proc = subprocess.run(
            [sys.executable, str(HOOK)], cwd=str(folder), env=env, text=True,
            capture_output=True, input=json.dumps({"cwd": str(folder)}), check=False, timeout=60,
        )
        ctx = self.hook_context(proc, "SessionStart")
        self.assertIn("scoped to project 'auto-session-folder'", ctx)

    def test_session_start_degrades_when_diff_verb_missing(self) -> None:
        proc = self.run_hook([], {}, env=self.hook_env(bin_dir=self.nodiff_dir))
        ctx = self.hook_context(proc, "SessionStart")
        self.assertIn(
            "[Recall active memory is available. Consult it before trusting recollection.]",
            ctx,
        )
        self.assertNotIn("Recent graph activity", ctx)

    # --- --expansion: command-scoped mini-index, no primer ---
    def test_expansion_mode_emits_command_scoped_index(self) -> None:
        tpath = self.transcript("transcript-e.jsonl", [noise_line()])
        proc = self.run_hook(
            ["--expansion"],
            {
                "command_name": "/ship",
                "command_args": "retry budget capped at five attempts",
                "session_id": "sess-e",
                "transcript_path": str(tpath),
                "cwd": str(self.work),
            },
        )
        ctx = self.hook_context(proc, "UserPromptExpansion")
        self.assertIn(
            "[Recall mini-index for /ship retry budget capped at five attempts "
            "(ids + titles only). Command-scoped; do not ask or assert blind:]",
            ctx,
        )
        self.assertNotIn("[Recall primer: this forward pass]", ctx)
        self.assertRegex(ctx, r"\[obs:(?:[a-z0-9_-]+:)*[0-9a-f]{8}[0-9a-f-]*\]")

    def test_post_tool_success_clears_evidence_gate_for_the_same_turn(self) -> None:
        tpath = self.transcript("transcript-tool.jsonl", [noise_line()])
        base = {
            "session_id": "sess-tool",
            "turn_id": "turn-tool",
            "transcript_path": str(tpath),
            "cwd": str(self.work),
        }
        prompt = self.run_hook(["--prompt"], {**base, "prompt": "verify the hook lifecycle"})
        self.assertEqual(prompt.returncode, 0, prompt.stderr)
        tool = self.run_hook(
            ["--tool"],
            {
                **base,
                "tool_name": "Bash",
                "tool_input": {"command": "python3 -m unittest"},
                "tool_response": {"exit_code": 0},
            },
        )
        self.assertEqual(tool.returncode, 0, tool.stderr)
        self.assertEqual(tool.stdout, "")
        stop = self.run_hook(
            ["--stop"],
            {**base, "last_assistant_message": "All tests passed."},
        )
        self.assertEqual(stop.returncode, 0, stop.stderr)
        self.assertEqual(stop.stdout, "")


if __name__ == "__main__":
    unittest.main(verbosity=2)
