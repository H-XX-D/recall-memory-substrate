#!/usr/bin/env python3
"""Portable lifecycle hook for the Recall active-memory substrate.

Five modes:

  default (SessionStart): emit the standing directive plus a cheap 7d
    recent-activity summary from `recall diff --since 7d --summary`, scoped to
    whichever Recall DB the current directory routes to (a registered
    project's DB, or the global DB when the cwd matches no project). The scope
    is labelled accurately.

  --prompt (UserPromptSubmit): emit a minimal routing pointer for the incoming
    prompt: handle, title, address, and row-specific danger flags only. Scores,
    calibration, global tripwire counts, bodies, and conflict traces stay out of
    precompile context. The pointer forces awareness without competing with the
    required task-specific `recall compile`.

  --stop (Stop): the turn-end backstop, three independent terms. The dig term:
    the push can flag a row DIG REQUIRED, but a UserPromptSubmit hook cannot
    enforce the dig because it returns before the model acts, so the push
    records the obligation as per-session, per-turn state and this mode blocks
    the turn from ending until structured evidence shows a real Recall read.
    The impact term requires a targeted `recall impact` read when the tripped
    cell has explicit downstream dependents or attached code references. The
    evidence term: a reply that claims something works or passes without a
    verification command this turn is held once. Single-shot and
    loop-guarded: it nudges once, never hard-traps.

  --expansion (UserPromptExpansion): a slash command or MCP prompt just
    expanded; push the same thin mini-index keyed to the structured command
    plus args, index only, no primer.

  --tool (PostToolUse): record successful Recall reads and verification
    commands as normalized per-turn evidence. This is the primary Stop-hook
    evidence path on Codex and a transcript-independent fast path on Claude.

Fail-open by design: any error, timeout, or missing dependency falls back to the
directive alone. A prompt/session hook must never break submission. The
per-prompt compile is given a hard 4s timeout because it runs on every prompt.
The read loop never writes to any Recall DB; the only filesystem state is
private, TTL-bounded per-turn hook evidence.
"""
from itertools import zip_longest
import hashlib
import json
import os
import shlex
import re
import shutil
import subprocess
import sys
import time

DIRECTIVE = (
    "[Recall active memory is available. Consult it before trusting recollection.]\n"
    "Before relying on memory for a task this session, read from Recall first:\n"
    '  - recall compile "<task>"   : compiled context packet for what you are about to do\n'
    '  - recall search "<query>"   : lexical / semantic lookup\n'
    "  - recall cell show <id>       : expand one exact cell only when needed\n"
    "Asking the user for a fact you could retrieve is the same failure as asserting from "
    "unchecked memory: search Recall before asking.\n"
    "Write durable findings back via the write helper / `recall admit`, and pick the kind that fits so "
    "the write enriches the working state and is not just one more flat note: belief for a claim that can "
    "later be confirmed, contradicted, or superseded; task for an open action; objective for a goal; risk "
    "for a hazard worth tracking; observation, decision, or reflection otherwise. "
    "Do not assert from memory you have not checked here.\n"
    "You can also stand up a hyperedge PROGRAM that runs OUTSIDE the loop and keeps a rolling read "
    "(trend, watch, drift, quorum, score). When a value worth tracking over time, a state to watch "
    "for change, an attribution to monitor, or a claim needing k-of-m sign-off recurs, OFFER to "
    "create one instead of re-deriving it by hand."
)

# Minimal per-prompt routing instruction. Detailed notation and operating rules
# belong in the Recall skill, not in every prompt's precompile context.
PROMPT_DIRECTIVE = (
    "[Recall route only: this pointer is not evidence. Run recall_compile for "
    "the actual task, then expand marked IDs before relying on them. The user's "
    "prompt remains authoritative. Recurring checks: inspect matching standing programs "
    "and reuse them before proposing another.]"
)


def recall_bin() -> str:
    """Resolve the recall binary. The legacy routing wrapper first (retired at
    cutover but honored while present), then PATH, then the Homebrew symlink."""
    for cand in (
        os.path.expanduser("~/.recall/bin/recall"),
        shutil.which("recall"),
        "/opt/homebrew/bin/recall",
    ):
        if cand and os.path.exists(cand):
            return cand
    return ""


def read_hook_input() -> dict:
    """Parse the hook stdin JSON. Returns {} on tty / empty / malformed input."""
    try:
        if sys.stdin.isatty():
            return {}
        raw = sys.stdin.read()
        return json.loads(raw) if raw.strip() else {}
    except Exception:
        return {}


def _scope_label():
    """Describe the DB the cwd routes to, so the activity summary is labelled
    honestly. Returns (label, ok). `recall where` prints JSON
    {scope, dbPath, slug?, reason}. Fail-open: any error returns a neutral,
    non-overclaiming label."""
    recall = recall_bin()
    if not recall:
        return "recent graph activity", False
    try:
        out = subprocess.run(
            [recall, "where"],
            capture_output=True, text=True, timeout=3,
        )
        if out.returncode != 0:
            return "recent graph activity", False
        info = json.loads(out.stdout or "{}")
        if info.get("scope") == "project":
            slug = info.get("slug") or "project"
            return f"scoped to project '{slug}'", True
        return "graph-wide (global memory)", True
    except Exception:
        return "recent graph activity", False


def session_git_sync(cwd: str) -> None:
    """Session start: give the session folder its project graph and, inside a
    git repository whose remote already carries team memory
    (refs/recall/memory), install the pre-push hook and merge teammates'
    memory. A repository nobody opted in is left untouched. Fail-open and
    bounded: a slow or offline remote never delays the session past the
    timeout. RECALL_GIT_SYNC_AUTO=0 turns it off."""
    if os.environ.get("RECALL_GIT_SYNC_AUTO", "").strip() == "0":
        return
    if not cwd or not os.path.isdir(cwd):
        return
    recall = recall_bin()
    if not recall:
        return
    try:
        subprocess.run([recall, "git", "auto"], cwd=cwd, capture_output=True, text=True, timeout=20)
    except Exception:
        pass


def recent_summary() -> str:
    """Recent-activity summary from `recall diff --since 7d --summary`, or ''
    on any problem. The CLI owns DB routing. A nonzero exit (including an
    older CLI without the diff verb) degrades silently so partial/garbage
    stdout from a failed run is never injected into model context."""
    recall = recall_bin()
    if not recall:
        return ""
    try:
        out = subprocess.run(
            [recall, "diff", "--since", "7d", "--summary"],
            capture_output=True, text=True, timeout=8,
        )
        if out.returncode != 0:
            return ""  # do not inject partial/garbage stdout from a failed diff
        return (out.stdout or "").strip()[:2000]
    except Exception:
        return ""


def _sections(text: str, names) -> dict:
    """Slice top-level sections out of a `recall compile` text packet.

    A section starts at a line `^<name>:` and runs until the next such header.
    Returns {name: [content_lines]} for the requested names, dropping blanks
    and the `- none` placeholder, with or without the v5 section hint
    (`- none (populated by ...)`).
    """
    import re

    lines = text.splitlines()
    headers = [
        (i, m.group(1))
        for i, ln in enumerate(lines)
        for m in [re.match(r"^([a-z_]+):\s*$", ln)]
        if m
    ]
    out = {}
    for idx, (i, name) in enumerate(headers):
        if name not in names:
            continue
        end = headers[idx + 1][0] if idx + 1 < len(headers) else len(lines)
        body = []
        for l in lines[i + 1:end]:
            s = l.strip()
            if not s or s == "- none" or s.startswith("- none ("):
                continue
            body.append(l)
        out[name] = body
    return out


def _trim(line: str, n: int) -> str:
    line = line.strip()
    return (line[: n - 1] + "…") if len(line) > n else line


def _row_title(body: str) -> str:
    """The engageable claim of an index row, for the dig state. A v5 compile
    row is the whole score notation (handle "Title" conf(..) .. score(..)),
    and every row carries the same notation words (review, score, ...), so
    storing the raw row as the flagged cell's title would let the stop gate's
    content-overlap match fire on almost any substantive reply. Only the
    quoted title is the cell's claim. A row without a quoted title (legacy
    rows were the bare title) passes through whole."""
    m = re.search(r'"([^"]+)"', body)
    return m.group(1).strip() if m else body


def _route_row(body: str) -> str:
    """Reduce a compile score row to its routing payload only.

    V5 relevant-memory rows carry confidence, calibration, currency, salience,
    and graph counters. Those fields belong in the real compile, not in ambient
    precompile context. Preserve only the handle (including a leading ^), the
    quoted title, and let build_mini_index append the canonical cell address.
    Legacy bare-title rows remain supported.
    """
    handle = re.match(r"(\^?[a-z_]+_[0-9a-f]{4,})\s+", body)
    title = re.search(r'"([^"]+)"', body)
    if handle and title:
        return f'{handle.group(1)} "{title.group(1).strip()}"'
    return _row_title(body)


def build_mini_index(rel, conflict_lines, stale_lines, flagged_out=None, header=None) -> str:
    """Assemble the mini-index from compile section lines (ids + titles only),
    flagging a row only when the cell ITSELF is the superseded side of a
    contradiction or is stale. Pure (no subprocess), so it is unit-tested."""
    if not rel:
        return ""
    # Danger sets: which cells are the SUPERSEDED side of a contradiction (the
    # target after `->`) or are flagged stale. Used to mark a row only when the
    # row ITSELF may not be current, so the dig call scales with real risk
    # instead of crying wolf on every dense-graph supersession trail.
    # ids may be bare (project scope) or graph-prefixed (home/union scope,
    # e.g. `home:1750a919-...`). Match the 8-hex core regardless of an optional
    # `graph:` prefix so flagging works in BOTH scopes; without this the whole
    # flag/dig mechanism silently dies at home scope.
    challenged_ids = set(re.findall(r"->(?:[a-z0-9_-]+:)*([0-9a-f]{8})", " ".join(conflict_lines)))
    # v5 stale_or_low_trust rows end with the same trailing [kind:key] token as
    # relevant rows (health findings use [stale:key]); key off that token. The
    # legacy `stale:(id)` prefix regex never matches the v5 per-cell rows.
    stale_ids = set()
    for ln in stale_lines:
        m = re.search(r"\[[a-z_]+:((?:[a-z0-9_-]+:)*[0-9a-f]{8})[0-9a-f-]*\]\s*$", ln)
        if m:
            stale_ids.add(m.group(1).split(":")[-1])
    index = []
    flagged = False
    for ln in rel[:5]:
        m = re.search(r"\[([a-z_]+):((?:[a-z0-9_-]+:)*[0-9a-f]{8}[0-9a-f-]*)\]\s*$", ln)
        full_id = m.group(2) if m else ""
        core = re.match(r"[0-9a-f]{8}", full_id.split(":")[-1]) if full_id else None
        short = core.group(0) if core else ""
        cid = f"{m.group(1)}:{full_id}" if m else ""  # full (possibly prefixed) id for expansion
        body = re.sub(r"\s*\[[a-z_]+:[a-z0-9_:-]+\]\s*$", "", ln).lstrip("- ").strip()
        route = _route_row(body)
        tag = ""
        if short and short in stale_ids:
            tag, flagged = "  [STALE]", True
            if flagged_out is not None:
                flagged_out.append({"id": short, "title": _row_title(body)})
        elif short and short in challenged_ids:
            tag, flagged = "  [SUPERSEDED?]", True
            if flagged_out is not None:
                flagged_out.append({"id": short, "title": _row_title(body)})
        index.append(f"- {_trim(route, 110)}" + (f"  [{cid}]" if cid else "") + tag)
    if not index:
        return ""
    parts = [header or "[Recall mini-index for THIS prompt (ids + titles only). You now know what exists, so do not ask or assert blind:]"]
    parts += index
    if flagged:
        # A SHOWN row may not be current: reading its title alone is unsafe.
        parts.append(
            "DIG REQUIRED: a row above is marked [SUPERSEDED?] or [STALE]; its title may be out of date. "
            'Run recall compile "<task>" and recall cell show <id> on it BEFORE you act on it.'
        )
    return "\n".join(parts)


def prompt_digest(prompt: str, cwd: str, flagged_out=None, header: str = None) -> str:
    """Build a routing-only MINI index of cells relevant to `prompt`.

    Compile owns relevance and emits a loud miss for weak overlap. This layer
    forwards only ids, titles, and row-specific danger flags; bodies, global
    health, the conflict trace, and calibration stay in a real task compile.

    Returns "" on short prompt, missing binary, error, timeout, or no match
    (relevance gating: a weak/empty match pushes nothing extra).
    """
    prompt = (prompt or "").strip()
    if len(prompt) < 6:
        return ""
    recall = recall_bin()
    if not recall:
        return ""
    try:
        res = subprocess.run(
            [recall, "compile", prompt[:400], "--limit", "5", "--words", "260", "--no-health"],
            capture_output=True, text=True, timeout=4,
            cwd=(cwd if cwd and os.path.isdir(cwd) else None),
        )
        if res.returncode != 0:
            return ""
        out = res.stdout or ""
    except Exception:
        return ""

    secs = _sections(out, ["relevant_memory", "tasks", "risks", "active_beliefs", "standing_programs", "conflicts", "stale_or_low_trust"])
    digest = build_mini_index(
        [row for rows in zip_longest(
            secs.get("risks", []), secs.get("tasks", []),
            secs.get("active_beliefs", []), secs.get("relevant_memory", []),
        ) for row in rows if row],
        secs.get("conflicts", []),
        secs.get("stale_or_low_trust", []),
        flagged_out,
        header=header,
    )
    program_rows = []
    for line in secs.get("standing_programs", [])[:3]:
        handle = re.search(r"\[program:([a-z0-9_:-]+)\]", line)
        if not handle:
            continue
        title = _row_title(line)
        state = re.search(r"state=([^\n]+)$", line)
        program_rows.append(f'- {handle.group(1)} "{_trim(title, 90)}"' + (f' [{_trim(state.group(1), 90)}]' if state else ""))
    if program_rows:
        digest += ("\n" if digest else "") + "[Recall standing-program routes: inspect current state before relying on results; discovery does not execute.]\n" + "\n".join(program_rows)
    if digest and flagged_out:
        _enrich_flagged_impact(flagged_out, cwd)
        notice = _impact_notice(flagged_out)
        if notice:
            digest += "\n" + notice
    return digest


def _short_id(value: str) -> str:
    """Normalize a key/address to the eight-hex id shown by the mini-index."""
    core = str(value or "").split(":")[-1]
    m = re.match(r"[0-9a-f]{8}", core, re.IGNORECASE)
    return m.group(0).lower() if m else core


def _enrich_flagged_impact(flagged, cwd: str) -> None:
    """Attach bounded impact reports to flagged rows through the public CLI.

    This deliberately does not read SQLite directly. `recall impact` owns DB
    routing and graph semantics; the hook only consumes its structured result.
    Fail-open when the verb is unavailable, times out, or returns malformed JSON.
    """
    roots = []
    for item in (flagged or []):
        if isinstance(item, dict):
            cid = _short_id(item.get("id") or "")
            if cid and cid not in roots:
                roots.append(cid)
    recall = recall_bin()
    if not recall or not roots:
        return
    try:
        res = subprocess.run(
            [recall, "impact", *roots, "--depth", "4", "--limit", "50"],
            capture_output=True, text=True, timeout=3,
            cwd=(cwd if cwd and os.path.isdir(cwd) else None),
        )
        if res.returncode != 0:
            return
        reports = (json.loads(res.stdout or "{}") or {}).get("reports") or []
    except Exception:
        return
    by_root = {_short_id((r.get("root") or {}).get("key") or ""): r for r in reports if isinstance(r, dict)}
    for item in flagged:
        if not isinstance(item, dict):
            continue
        report = by_root.get(_short_id(item.get("id") or ""))
        if not report:
            continue
        item["downstream"] = _impact_rows(report.get("affected") or [])
        item["attached"] = _impact_rows(report.get("attached") or [])
        item["impact_truncated"] = bool(report.get("truncated"))


def _impact_rows(rows) -> list:
    out = []
    for row in rows:
        if not isinstance(row, dict):
            continue
        cid = _short_id(row.get("key") or "")
        if not cid:
            continue
        out.append({
            "id": cid,
            "title": str(row.get("title") or ""),
            "via": str(row.get("via") or ""),
            "depth": int(row.get("depth") or 1),
        })
    return out


def _impact_notice(flagged) -> str:
    roots = []
    targets = []
    truncated = False
    for item in (flagged or []):
        if not isinstance(item, dict):
            continue
        rows = (item.get("downstream") or []) + (item.get("attached") or [])
        if not rows:
            continue
        root = _short_id(item.get("id") or "")
        if root and root not in roots:
            roots.append(root)
        truncated = truncated or bool(item.get("impact_truncated"))
        for row in rows:
            cid = _short_id(row.get("id") or "")
            if cid and cid not in targets:
                targets.append(cid)
    if not roots:
        return ""
    shown = ", ".join(targets[:8])
    overflow = " … (report capped; inspect the full result)" if truncated or len(targets) > 8 else ""
    return (
        "IMPACT CHECK REQUIRED: the tripped cell reaches downstream or attached "
        f"cell(s): {shown}{overflow}. Run recall impact {' '.join(roots)} and verify "
        "the affected code, bridges, and tests before finishing."
    )


# ---------------------------------------------------------------------------
# Dig backstop (Stop hook)
# ---------------------------------------------------------------------------
# The per-prompt push can flag a row DIG REQUIRED, but a UserPromptSubmit hook
# cannot enforce the dig: it has already returned before the model acts. So the
# push records the obligation as per-session, per-turn state, and the Stop hook below
# refuses to let the turn end until the transcript shows a real Recall read.
# Single-shot + loop-guarded: it nudges once, never hard-traps.

# Dig state lives beside the store, not in it: $RECALL_HOME/.dig_pending when
# RECALL_HOME is set, else ~/.recall/.dig_pending.
STATE_DIR = os.path.join(
    os.environ.get("RECALL_HOME") or os.path.expanduser("~/.recall"),
    ".dig_pending",
)
TURN_STATE_DIR = os.path.join(
    os.environ.get("RECALL_HOME") or os.path.expanduser("~/.recall"),
    ".hook_turn_state",
)
STATE_TTL_SECONDS = int(os.environ.get("RECALL_HOOK_STATE_TTL", "172800"))

# A Recall READ inside a transcript tool_use line: CLI verbs or the MCP read tools.
RECALL_READ_RE = re.compile(
    r"recall\s+(?:compile|search|semantic|cell\s+show|impact|subgraph|beliefs|maintenance)"
    r"|recall_peek\.py"
    r"|mcp__recall__recall_(?:compile|search|semantic|cell|subgraph|beliefs|status)",
    re.IGNORECASE,
)


def _state_path(session_id: str, turn_id: str = "") -> str:
    if not session_id:
        return ""
    key = session_id + ("\0" + turn_id if turn_id else "")
    safe = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
    return os.path.join(STATE_DIR, safe + ".json")


def _turn_base(data: dict) -> str:
    session_id = str(data.get("session_id") or data.get("sessionId") or "")
    if not session_id:
        return ""
    turn_id = str(data.get("turn_id") or data.get("turnId") or "")
    key = session_id + ("\0" + turn_id if turn_id else "")
    safe = hashlib.sha256(key.encode("utf-8")).hexdigest()[:24]
    return os.path.join(TURN_STATE_DIR, safe)


def _atomic_json(path: str, payload: dict) -> None:
    """Best-effort private atomic write. Hook state is ephemeral, never memory."""
    os.makedirs(os.path.dirname(path), mode=0o700, exist_ok=True)
    try:
        os.chmod(os.path.dirname(path), 0o700)
    except Exception:
        pass
    tmp = f"{path}.tmp-{os.getpid()}"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as f:
            json.dump(payload, f)
        os.replace(tmp, path)
    finally:
        try:
            if os.path.exists(tmp):
                os.remove(tmp)
        except Exception:
            pass


def _prune_state_dir(path: str) -> None:
    """Remove abandoned hook-state files after a bounded TTL."""
    try:
        cutoff = time.time() - max(60, STATE_TTL_SECONDS)
        for name in os.listdir(path):
            target = os.path.join(path, name)
            if os.path.isfile(target) and os.path.getmtime(target) < cutoff:
                os.remove(target)
    except Exception:
        pass


def start_turn_state(data: dict) -> None:
    """Create one normalized turn record and clear stale evidence markers."""
    base = _turn_base(data)
    if not base:
        return
    try:
        _prune_state_dir(TURN_STATE_DIR)
        for suffix in (".dig", ".impact", ".verify"):
            try:
                os.remove(base + suffix)
            except FileNotFoundError:
                pass
        _atomic_json(base + ".json", {
            "created_at": int(time.time()),
            "from_line": _transcript_len(data.get("transcript_path", "")),
        })
    except Exception:
        pass


def _mark_turn(base: str, suffix: str) -> None:
    if not base:
        return
    try:
        os.makedirs(TURN_STATE_DIR, mode=0o700, exist_ok=True)
        try:
            os.chmod(TURN_STATE_DIR, 0o700)
        except Exception:
            pass
        fd = os.open(base + suffix, os.O_WRONLY | os.O_CREAT, 0o600)
        os.close(fd)
    except Exception:
        pass


def _turn_has(data: dict, suffix: str) -> bool:
    base = _turn_base(data)
    return bool(base and os.path.exists(base + suffix))


def _turn_started(data: dict) -> bool:
    base = _turn_base(data)
    return bool(base and os.path.exists(base + ".json"))


def _cleanup_turn_state(data: dict) -> None:
    base = _turn_base(data)
    if not base:
        return
    for suffix in (".json", ".dig", ".impact", ".verify"):
        try:
            os.remove(base + suffix)
        except Exception:
            pass
    pending = _state_path(
        data.get("session_id") or data.get("sessionId") or "",
        data.get("turn_id") or data.get("turnId") or "",
    )
    try:
        if pending:
            os.remove(pending)
    except Exception:
        pass


def _transcript_len(transcript_path: str) -> int:
    try:
        if transcript_path and os.path.exists(transcript_path):
            with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
                return sum(1 for _ in f)
    except Exception:
        pass
    return 0


def write_pending_dig(data: dict, flagged) -> None:
    """Persist (when flagged) or clear (when not) this turn's dig obligation,
    keyed by session id. Records each flagged cell's id AND title (the title is
    what the Stop hook needs to tell whether the turn's reply engaged the cell)
    plus any bounded downstream/attachment report and the transcript length at
    submit time so the Stop hook only scans this turn. `flagged` items may be
    ids (str) or enriched dicts. Fail-open."""
    path = _state_path(
        data.get("session_id") or data.get("sessionId") or "",
        data.get("turn_id") or data.get("turnId") or "",
    )
    if not path:
        return
    try:
        by_id = {}
        for item in (flagged or []):
            if isinstance(item, dict):
                cid = str(item.get("id") or "")
                title = str(item.get("title") or "")
            else:
                cid, title = str(item), ""
                item = {}
            if not cid:
                continue
            entry = by_id.setdefault(cid, {"title": "", "downstream": [], "attached": [], "impact_truncated": False})
            if title and not entry["title"]:
                entry["title"] = title
            for family in ("downstream", "attached"):
                for row in (item.get(family) or []):
                    rid = _short_id(row.get("id") or "") if isinstance(row, dict) else ""
                    if rid and all(existing.get("id") != rid for existing in entry[family]):
                        entry[family].append({**row, "id": rid})
            entry["impact_truncated"] = entry["impact_truncated"] or bool(item.get("impact_truncated"))
        if by_id:
            _prune_state_dir(STATE_DIR)
            ids = sorted(by_id)
            impact = []
            for root in ids:
                for family in ("downstream", "attached"):
                    for row in by_id[root][family]:
                        impact.append({**row, "root": root, "family": family})
            payload = {
                "ids": ids,
                "titles": [by_id[i]["title"] for i in ids],
                "impact": impact,
                "impact_roots": [i for i in ids if by_id[i]["downstream"] or by_id[i]["attached"]],
                "impact_truncated": any(by_id[i]["impact_truncated"] for i in ids),
                "from_line": _transcript_len(data.get("transcript_path", "")),
            }
            _atomic_json(path, payload)
        elif os.path.exists(path):
            os.remove(path)  # no obligation this turn: clear any stale one
    except Exception:
        pass


def _transcript_tool_uses(transcript_path: str, from_line: int):
    """Yield structured Claude tool-use blocks from a transcript fallback.

    Codex hook logic uses PostToolUse markers instead. The transcript format is
    not a stable cross-runtime interface, so malformed or unfamiliar records are
    ignored rather than substring-matched.
    """
    try:
        if not transcript_path or not os.path.exists(transcript_path):
            return
        with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
            lines = f.readlines()
    except Exception:
        return
    for raw in lines[max(0, from_line):]:
        try:
            obj = json.loads(raw)
        except Exception:
            continue
        if obj.get("type") != "assistant":
            continue
        content = (obj.get("message") or {}).get("content")
        if not isinstance(content, list):
            continue
        for part in content:
            if isinstance(part, dict) and part.get("type") == "tool_use":
                yield part.get("name") or "", part.get("input") or {}


def did_dig(transcript_path: str, from_line: int) -> bool:
    """True if a real Recall read tool call appears after the turn boundary.

    Fail-open when the transcript is missing; otherwise only structured
    assistant tool-use blocks count, never prose containing the words.
    """
    if not transcript_path or not os.path.exists(transcript_path):
        return True
    for name, tool_input in _transcript_tool_uses(transcript_path, from_line):
        rendered = name + " " + json.dumps(tool_input, sort_keys=True)
        if RECALL_READ_RE.search(rendered):
            return True
    return False


def did_impact(transcript_path: str, from_line: int, required_roots=None) -> bool:
    """True only when the turn inspected every required impact root."""
    if not transcript_path or not os.path.exists(transcript_path):
        return True
    seen = set()
    for name, tool_input in _transcript_tool_uses(transcript_path, from_line):
        seen.update(_impact_command_roots(name, tool_input))
    required = {_short_id(root) for root in (required_roots or []) if _short_id(root)}
    return required.issubset(seen) if required else bool(seen)


def _is_impact_tool_use(name: str, tool_input) -> bool:
    """Recognize an executed CLI impact command with at least one root."""
    return bool(_impact_command_roots(name, tool_input))


def _impact_command_roots(name: str, tool_input) -> list:
    """Extract roots from an actual shell command position, not quoted prose."""
    if str(name).lower() != "bash" or not isinstance(tool_input, dict):
        return []
    command = tool_input.get("command", "")
    if not isinstance(command, str):
        return []
    try:
        lexer = shlex.shlex(command, posix=True, punctuation_chars=";&|")
        lexer.whitespace_split = True
        lexer.commenters = ""
        tokens = list(lexer)
    except Exception:
        return []
    boundaries = {";", "&&", "||", "|", "&"}
    for i in range(len(tokens) - 1):
        if os.path.basename(tokens[i]) != "recall" or tokens[i + 1] != "impact":
            continue
        if i > 0 and tokens[i - 1] not in boundaries:
            continue
        roots = []
        for token in tokens[i + 2:]:
            if token in boundaries or token.startswith("-"):
                break
            root = _short_id(token)
            if root and root not in roots:
                roots.append(root)
        return roots
    return []


def _record_impact_roots(base: str, roots) -> None:
    if not base or not roots:
        return
    path = base + ".impact"
    existing = []
    try:
        with open(path, "r", encoding="utf-8") as f:
            existing = (json.load(f) or {}).get("roots") or []
    except Exception:
        pass
    merged = list(dict.fromkeys([_short_id(root) for root in existing + list(roots) if _short_id(root)]))
    _atomic_json(path, {"roots": merged})


def _turn_has_impact(data: dict, required_roots) -> bool:
    base = _turn_base(data)
    if not base:
        return False
    try:
        with open(base + ".impact", "r", encoding="utf-8") as f:
            seen = set((json.load(f) or {}).get("roots") or [])
    except Exception:
        return False
    required = {_short_id(root) for root in (required_roots or []) if _short_id(root)}
    return bool(required) and required.issubset(seen)


# Function words plus a few ultra-generic domain words, dropped before content
# overlap so a flagged title and an unrelated reply do not "engage" on filler.
_ENGAGE_STOP = {
    "this", "that", "with", "from", "into", "your", "have", "will", "when",
    "then", "than", "they", "them", "what", "which", "were", "been", "over",
    "under", "about", "after", "before", "while", "here", "there", "their",
    "would", "could", "should", "does", "done", "like", "just", "yeah", "also",
    "very", "much", "more", "most", "some", "such", "only", "even", "still",
    "back", "onto", "upon", "recall", "memory", "cell", "cells",
}


def _content_tokens(text: str) -> set:
    import re
    return {
        w for w in re.findall(r"[a-z0-9]+", (text or "").lower())
        if len(w) >= 4 and w not in _ENGAGE_STOP
    }


def _assistant_text(transcript_path: str, from_line: int) -> str:
    """The assistant's response text for this turn (transcript lines from the
    submit boundary onward). Used to tell whether the reply engaged a flagged
    cell. Fail-open: unreadable transcript returns ""."""
    try:
        if not transcript_path or not os.path.exists(transcript_path):
            return ""
        with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
            lines = f.readlines()
    except Exception:
        return ""
    out = []
    for raw in lines[max(0, from_line):]:
        try:
            obj = json.loads(raw)
        except Exception:
            continue
        if obj.get("type") != "assistant":
            continue
        content = (obj.get("message") or {}).get("content")
        if isinstance(content, list):
            for part in content:
                if isinstance(part, dict) and part.get("type") == "text":
                    out.append(part.get("text") or "")
        elif isinstance(content, str):
            out.append(content)
    return "\n".join(out)


def response_engages(text: str, ids, titles) -> bool:
    """True if the turn's reply actually engaged a flagged cell: it names the
    cell id, or it shares two-plus distinctive content words with the cell's
    title (the signature of propagating that cell's claim). A reply that engages
    no flagged cell did not lean on it, so it owes no dig."""
    if not text:
        return False
    low = text.lower()
    for cid in (ids or []):
        short = str(cid).split(":")[-1]
        if short and short in low:
            return True
    resp = _content_tokens(low)
    if not resp:
        return False
    for title in (titles or []):
        if len(resp & _content_tokens(title)) >= 2:
            return True
    return False


VERIFICATION_CMD_RE = re.compile(
    r"\b(pytest|python(?:3)?\s+-m\s+(?:pytest|unittest)|jest|mocha|vitest|"
    r"cargo\s+test|go\s+test|"
    r"npm\s+(?:test|run\s+(?:test(?::[\w-]+)*|lint|build|check|typecheck|verify|e2e|smoke(?::[\w-]+)*|release:check)\b)|"
    r"pnpm\s+(?:test|run\s+(?:test(?::[\w-]+)*|lint|build|check|typecheck|verify|e2e|smoke(?::[\w-]+)*)\b)|"
    r"yarn\s+(?:test|run\s+(?:test(?::[\w-]+)*|lint|build|check|typecheck|verify|e2e|smoke(?::[\w-]+)*)\b)|"
    r"node\s+(?:--check|--test)|tsc\b|make\s+(?:test|check|verify)\b|"
    r"(?:test|lint|build|check|verify)(?:\.sh|\.py|\.mjs|\.js)\b)",
    re.IGNORECASE,
)


def _explicit_nonzero_exit(value) -> bool:
    """Find explicit non-zero process results without assuming one wire shape."""
    if isinstance(value, dict):
        for key, item in value.items():
            if key in {"exit_code", "exitCode", "returncode", "return_code"}:
                try:
                    if int(item) != 0:
                        return True
                except Exception:
                    pass
            if _explicit_nonzero_exit(item):
                return True
    elif isinstance(value, list):
        return any(_explicit_nonzero_exit(item) for item in value)
    return False


def record_tool_evidence(data: dict) -> None:
    """Record successful Recall reads and verification commands for this turn."""
    if _explicit_nonzero_exit(data.get("tool_response")):
        return
    name = str(data.get("tool_name") or "")
    tool_input = data.get("tool_input") or {}
    rendered = name + " " + json.dumps(tool_input, sort_keys=True)
    base = _turn_base(data)
    if RECALL_READ_RE.search(rendered):
        _mark_turn(base, ".dig")
    impact_roots = _impact_command_roots(name, tool_input)
    if impact_roots:
        _record_impact_roots(base, impact_roots)
    command = tool_input.get("command", "") if isinstance(tool_input, dict) else ""
    if name == "Bash" and isinstance(command, str) and VERIFICATION_CMD_RE.search(command):
        _mark_turn(base, ".verify")


def _dig_reason(data: dict) -> str:
    """Push-designated dig + impact terms for flagged/superseded cells.

    A generic read satisfies the root dig. When the pushed report found affected
    or attached cells, only the targeted impact command satisfies that additional
    obligation. State is consumed here, so it fires at most once. Fail-open.
    """
    path = _state_path(
        data.get("session_id") or data.get("sessionId") or "",
        data.get("turn_id") or data.get("turnId") or "",
    )
    if not path or not os.path.exists(path):
        return ""
    try:
        with open(path, "r", encoding="utf-8") as f:
            state = json.load(f)
    except Exception:
        return ""
    try:
        os.remove(path)  # single-shot: consume the obligation now
    except Exception:
        pass
    ids = state.get("ids") or []
    if not ids:
        return ""
    transcript = data.get("transcript_path", "")
    from_line = int(state.get("from_line", 0) or 0)
    turn_started = _turn_started(data)
    dug = _turn_has(data, ".dig") if turn_started else did_dig(transcript, from_line)
    impact_rows = state.get("impact") or []
    impact_required = bool(state.get("impact_roots") and impact_rows)
    required_roots = state.get("impact_roots") or []
    impact_checked = (
        _turn_has_impact(data, required_roots)
        if turn_started
        else did_impact(transcript, from_line, required_roots)
    )
    if dug and (not impact_required or impact_checked):
        return ""
    # Precision gate: only hold the turn open if the reply actually engaged a
    # flagged cell. Fires on reliance, not merely on a stale row in the index.
    response = data.get("last_assistant_message")
    if not isinstance(response, str):
        response = _assistant_text(transcript, from_line)
    engaged_ids = ids + [row.get("id") for row in impact_rows if isinstance(row, dict)]
    engaged_titles = (state.get("titles") or []) + [row.get("title") for row in impact_rows if isinstance(row, dict)]
    if not response_engages(response, engaged_ids, engaged_titles):
        return ""
    if impact_required and not impact_checked:
        roots = " ".join((state.get("impact_roots") or [])[:5])
        affected = ", ".join(dict.fromkeys(
            str(row.get("id") or "") for row in impact_rows if isinstance(row, dict)
        ))
        capped = " The impact report was capped; continue from its boundary." if state.get("impact_truncated") else ""
        return (
            "IMPACT CHECK REQUIRED: a superseded/stale Recall tripwire reaches "
            f"downstream or attached cell(s): {affected}. A general Recall read is "
            f"not enough. Run recall impact {roots}, inspect the reported paths, and "
            f"verify affected code, language bridges, and tests before finishing.{capped}"
        )
    shown = ", ".join(ids[:5])
    return (
        "DIG REQUIRED fired this turn on superseded/stale Recall cell(s): "
        f"{shown}. The turn ended without reading them. Run "
        'recall compile "<task>" (or recall cell show <id>) on the flagged '
        "cell(s), and correct anything asserted from a stale row, before finishing."
    )


def _turn_start(transcript_path: str) -> int:
    """Line index of this turn's last user message, so a stop-detected term scans
    only the current turn. Fail-open: unreadable transcript returns 0."""
    try:
        with open(transcript_path, "r", encoding="utf-8", errors="ignore") as f:
            lines = f.readlines()
    except Exception:
        return 0
    start = 0
    for i, raw in enumerate(lines):
        try:
            if json.loads(raw).get("type") == "user":
                start = i
        except Exception:
            continue
    return start


def _claimed_done(text: str) -> bool:
    """Conservative trigger: a strong correctness/completion claim, NOT a casual
    'done'. Biased to miss rather than false-fire, so the gate stays sharp."""
    if not text:
        return False
    import re
    return bool(re.search(
        r"\b(all\s+)?tests?\s+pass(?:e[sd]|ing)?\b|\ball\s+green\b|"
        r"\bbuild\s+(?:succeed|pass)\w*\b|\bverified\s+(?:working|green|it\s+works)\b|"
        r"\bconfirmed\s+working\b|\bit\s+works\s+now\b|\bnow\s+works\b|"
        r"\bfix\s+works\b|\bworks\s+as\s+expected\b|\bshipped\s+(?:it|the|this|that)\b|\bis\s+passing\b",
        text, re.I))


def _ran_verification(transcript_path: str, from_line: int, data: dict = None) -> bool:
    """True when this turn recorded a successful verification command.

    PostToolUse state is authoritative. Structured Claude transcript parsing is
    retained only as a fail-open compatibility path for sessions started before
    the PostToolUse hook was installed.
    """
    if data and _turn_started(data):
        return _turn_has(data, ".verify")
    if not transcript_path or not os.path.exists(transcript_path):
        return True
    for name, tool_input in _transcript_tool_uses(transcript_path, from_line):
        command = tool_input.get("command", "") if isinstance(tool_input, dict) else ""
        if name == "Bash" and isinstance(command, str) and VERIFICATION_CMD_RE.search(command):
            return True
    return False


def _evidence_reason(data: dict) -> str:
    """Term 2 (stop-detected): the reply claims something works/passes/is done but
    no verification command ran this turn. Opt out with RECALL_GATE_EVIDENCE=0."""
    transcript = data.get("transcript_path", "")
    start = _turn_start(transcript)
    response = data.get("last_assistant_message")
    if not isinstance(response, str):
        response = _assistant_text(transcript, start)
    if not _claimed_done(response):
        return ""
    if _ran_verification(transcript, start, data):
        return ""
    return (
        "EVIDENCE REQUIRED: this turn claims something works / passes / is done, "
        "but no test, build, or run command appears in the turn. Run the "
        "verification and quote its output, or soften the claim to what you "
        "actually checked, before finishing."
    )


def stop_backstop(data: dict) -> str:
    """Multi-term turn-end gate. Each term is a {trigger, required action,
    transcript signature}; a term blocks only when its action is owed and unmet.
    Loop-guarded (fires at most once per cycle) and fail-open throughout."""
    if data.get("stop_hook_active"):
        _cleanup_turn_state(data)
        return ""  # already blocked once this cycle; never loop
    reasons = []
    dig = _dig_reason(data)
    if dig:
        reasons.append(dig)
    if os.environ.get("RECALL_GATE_EVIDENCE", "1") != "0":
        ev = _evidence_reason(data)
        if ev:
            reasons.append(ev)
    _cleanup_turn_state(data)
    return "\n\n".join(reasons)


def main() -> int:
    # --stop:      turn-end backstop (dig + impact + evidence terms).
    # --tool:      normalized PostToolUse evidence capture.
    # --expansion: command-scoped mini-index push.
    # --prompt:    per-prompt push (mini relevance index + primer).
    # default:     full SessionStart payload (directive + 7d recent-activity diff).
    argv = sys.argv[1:]
    data = read_hook_input()

    if "--tool" in argv:
        record_tool_evidence(data)
        return 0

    if "--stop" in argv:
        reason = stop_backstop(data)
        if reason:
            print(json.dumps({"decision": "block", "reason": reason}))
        return 0

    # --expansion (UserPromptExpansion): a slash command or MCP prompt just expanded.
    # Push the SAME thin mini-index, but keyed to the structured command + args (not
    # the raw prompt text), so the command body lands with command-scoped memory.
    # Index only, no primer: the UserPromptSubmit push already delivered the directive
    # this turn. Records a dig obligation if a command-relevant row is flagged.
    if "--expansion" in argv:
        cmd = (data.get("command_name") or "").strip().lstrip("/")
        cargs = (data.get("command_args") or "").strip()
        query = (cmd + " " + cargs).strip()
        flagged = []
        header = (
            f"[Recall mini-index for /{cmd}"
            + (f" {cargs}" if cargs else "")
            + " (ids + titles only). Command-scoped; do not ask or assert blind:]"
        )
        digest = prompt_digest(query, data.get("cwd", ""), flagged, header=header) if query else ""
        if digest:
            write_pending_dig(data, flagged)
            print(json.dumps({"hookSpecificOutput": {
                "hookEventName": "UserPromptExpansion", "additionalContext": digest}}))
        else:
            print(json.dumps({}))
        return 0

    prompt_mode = "--prompt" in argv
    event = "UserPromptSubmit" if prompt_mode else "SessionStart"

    ctx = DIRECTIVE
    if prompt_mode:
        start_turn_state(data)
        flagged: list = []
        digest = prompt_digest(data.get("prompt", ""), data.get("cwd", ""), flagged)
        ctx = digest + "\n\n" + PROMPT_DIRECTIVE if digest else PROMPT_DIRECTIVE
        write_pending_dig(data, flagged)
    else:
        session_git_sync(data.get("cwd") or os.getcwd())
        summary = recent_summary()
        if summary:
            label, _ = _scope_label()
            ctx += f"\n\nRecent graph activity (last 7d, {label}):\n" + summary

    print(json.dumps({
        "hookSpecificOutput": {
            "hookEventName": event,
            "additionalContext": ctx,
        }
    }))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
