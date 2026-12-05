"""Private helper for the workflow. Run at the original repository root on POSIX."""
import contextlib
import fcntl
import fnmatch
import json
import os
from pathlib import Path, PurePosixPath
import re
import signal
import secrets
import xml.etree.ElementTree as ET
import subprocess as sp
import sys
import tempfile
import time


def git(*args, cwd=None, data=None, env=None):
    p = sp.run(["git", *args], cwd=cwd, input=data, capture_output=True, env=env)
    if p.returncode:
        raise ValueError(p.stderr.decode(errors="replace")[-2000:] or "git command failed")
    return p.stdout


def require(condition, message):
    if not condition:
        raise ValueError(message)


def paths(raw):
    return [os.fsdecode(p) for p in raw.split(b"\0") if p]


def changed(a, b):
    return paths(git("diff", "--no-renames", "--name-only", "-z", a, b))


def sha(ref):
    return git("rev-parse", "--verify", ref).decode().strip()


def inside(path, directory):
    return directory == "." or path == directory or path.startswith(directory + "/")


def valid_path(s):
    return isinstance(s, str) and s not in ("", ".") and all(
        p not in ("", ".", "..", ".git") for p in s.split("/"))


def frozen(path, pattern):
    return fnmatch.fnmatchcase(path if "/" in pattern else PurePosixPath(path).name, pattern)


@contextlib.contextmanager
def checkout(commit):
    with tempfile.TemporaryDirectory(prefix="feathers-") as tmp:
        tree = Path(tmp).resolve() / "tree"
        git("worktree", "add", "--quiet", "--detach", str(tree), commit)
        try:
            yield tree
        finally:
            git("worktree", "remove", "--force", str(tree))


def atomic(path, content):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False, mode="w") as f:
        f.write(content)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name, path)


def load(path):
    return json.loads(path.read_text()) if path.exists() else []


def control(r):
    root = Path(git("rev-parse", "--show-toplevel").decode().strip())
    os.chdir(root)
    store = Path(git("rev-parse", "--path-format=absolute", "--git-common-dir").decode().strip()) / "autonomous-legacy-refactor"
    store.mkdir(exist_ok=True)
    ledger = store / "ledger.json"
    op = r["op"]
    if op == "discover":
        base = sha("HEAD")
        target = (root / r["target"]).resolve(strict=True).relative_to(root).as_posix()
        legacy = load(root / ".refactor" / "ledger.json")
        done = [e["id"] for e in legacy if e.get("status") in ("green", "skipped")]
        entries = [e for e in load(ledger) if inside(e["path"], target) or inside(target, e["path"])]
        occupied = []
        for e in entries:
            if e["base"] == base:
                occupied.append(e)
            elif e["head"] != e["base"] and sp.run(
                    ["git", "merge-base", "--is-ancestor", e["head"], base]).returncode != 0:
                occupied.append(e)
        return dict(base=base, target=target, done=done + [e["id"] for e in occupied],
                    paths=[e["path"] for e in occupied],
                    openItems=[e["id"] for e in occupied if e["status"] not in ("green", "skipped")],
                    reviews=[e for e in occupied if inside(e["path"], target)
                             and e["status"] == "needs_review"])
    if op == "queue":
        atomic(store / "queue.json", json.dumps(dict(base=r["base"], candidates=r["queue"]), indent=2) + "\n")
        return dict(saved=True)
    base, ident = r["base"], r["id"]
    require(re.fullmatch(r"[a-z0-9]+(?:-[a-z0-9]+)*", ident) and len(ident) <= 64, "invalid id")
    require(re.fullmatch(r"(?:[a-f0-9]{40}|[a-f0-9]{64})", base), "invalid base")
    directory = r["path"]
    require(valid_path(directory) and inside(directory, r["target"]), "invalid candidate path")
    git("cat-file", "-e", base + ":" + directory)
    if op == "start":
        # Separate invocations never claim or reset somebody else's branch.
        attempt = ident + "-" + secrets.token_hex(8)
        branch = "refactor/auto-" + attempt
        git("branch", branch, base)
        return dict(branch=branch)
    branch = r["branch"]
    require(branch.startswith("refactor/auto-" + ident + "-"), "wrong candidate branch")
    ref = "refs/heads/" + branch
    git("check-ref-format", ref)
    head = r["head"]
    if op != "apply":
        require(sha(ref) == head, "candidate branch moved")
    git("merge-base", "--is-ancestor", base, head)
    pattern = r["glob"]
    if op == "record":
        entry = r["entry"]
        require(all(entry[k] == r[k] for k in ("id", "base", "branch", "head", "path")), "receipt mismatch")
        if entry["status"] == "green":
            require(entry["verifiedHead"] == head == entry["reviewedHead"] and entry["blockers"] == [],
                    "green requires verification and review at HEAD")
        with (store / "ledger.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            rows = load(ledger)
            key = (base, ident)
            old = next((e for e in rows if (e["base"], e["id"]) == key), None)
            resuming = old and old["status"] == "needs_review" and old == r.get("previous")
            require(not old or old == entry or resuming or old["status"] not in ("green", "skipped", "needs_review"), "candidate already completed")
            rows = [e for e in rows if (e["base"], e["id"]) != key] + [entry]
            atomic(ledger, json.dumps(rows, indent=2) + "\n")
            atomic(store / "report.md", "# Refactor report\n\n" + "".join(
                f"- {e['id']} • {e['status']} • `{e['head']}` • `{e['branch']}`\n" for e in rows))
        return dict(head=head, recorded=True)
    if op == "apply":
        kind = r["kind"]
        with tempfile.TemporaryDirectory() as tmp:
            env = dict(os.environ, GIT_INDEX_FILE=str(Path(tmp) / "index"))
            git("read-tree", head, env=env)
            git("apply", "--cached", "--whitespace=nowarn", "-", env=env, data=r["patch"].encode())
            tree = git("write-tree", env=env).decode().strip()
        names = changed(head, tree)
        require(names, "empty patch")
        if kind == "freeze":
            additions = paths(git("diff", "--no-renames", "--diff-filter=A", "--name-only", "-z", head, tree))
            require(names == additions and all(frozen(p, pattern) for p in names), "freeze must only add matching files")
        else:
            require(all(inside(p, directory) and not frozen(p, pattern) for p in names), "outside scope or frozen file")
            if kind != "dep":
                require(set(names) <= set(r["allowed"]), "file outside approved spec")
        if kind == "dep":
            stats = git("diff", "--numstat", "--no-renames", "-z", head, tree).split(b"\0")
            count = sum(int(n) for row in stats if row for n in row.split(b"\t", 2)[:2])
            require(count <= r["limit"], "dependency break exceeds line limit")
        current = sha(ref)
        if current != head:
            require(git("rev-list", "--parents", "-n1", current).decode().split() == [current, head]
                    and sha(current + "^{tree}") == tree, "branch moved to different content")
            return dict(head=current, files=names)
        commit = git("commit-tree", tree, "-p", head, "-m", f"{kind}({ident}): bounded legacy refactor").decode().strip()
        git("update-ref", ref, commit, head)
        return dict(head=commit, files=names)
    if op == "verify":
        files = r["files"]
        if files:
            freeze = r["freeze"]
            git("merge-base", "--is-ancestor", freeze, head)
            require(not any(frozen(p, pattern) for p in changed(freeze, head)), "frozen tree changed")
        with checkout(head) as tree:
            with tempfile.TemporaryDirectory() as tmp:
                proof = Path(tmp) / "executed.json"
                junit = Path(tmp) / "junit.xml"
                env = dict(os.environ, REFACTOR_FROZEN_FILES=json.dumps(files),
                           REFACTOR_EXECUTED_FILE=str(proof), REFACTOR_JUNIT_FILE=str(junit))

                with sp.Popen(r["cmd"], cwd=tree, shell=True, env=env, stdout=sp.PIPE,
                              stderr=sp.STDOUT, start_new_session=True) as p:
                    try:
                        output, _ = p.communicate(timeout=r["timeout"])
                    except sp.TimeoutExpired:
                        os.killpg(p.pid, signal.SIGKILL)
                        p.communicate()
                        return dict(head=head, passed=False, diagnostics="verification timed out")
                diagnostics = output.decode(errors="replace").splitlines()[-40:]
                require(sha(ref) == head and git("rev-parse", "HEAD", cwd=tree).decode().strip() == head, "HEAD changed")
                require(not git("status", "--porcelain", "--untracked-files=all", cwd=tree), "tests left a dirty checkout")
                if p.returncode:
                    return dict(head=head, passed=False, diagnostics="\n".join(diagnostics)[-6000:])
                if files:
                    observed = load(proof)
                    require(isinstance(observed, list), "invalid execution manifest")
                    if junit.exists():
                        for case in ET.parse(junit).iter("testcase"):
                            file = case.get("file")
                            if file and all(case.find(k) is None for k in ("skipped", "failure", "error")):
                                resolved = (tree / file).resolve()
                                if resolved.is_relative_to(tree):
                                    observed.append(resolved.relative_to(tree).as_posix())
                    require(set(files) <= set(observed), "missing executed-test evidence")
        return dict(head=head, passed=True, diagnostics="")
    raise ValueError("unknown operation")


if __name__ == "__main__":
    try:
        result = dict(ok=True, data=control(json.load(sys.stdin)), clock=time.time())
    except Exception as exc:
        result = dict(ok=False, error=str(exc))
    print(json.dumps(result))
