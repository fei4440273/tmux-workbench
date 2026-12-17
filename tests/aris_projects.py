"""Integration tests for the ARIS project launcher with two temporary workspaces.

Run with python3 -B tests/aris_projects.py. Tests use system tmux, a copied app,
private tmux sockets, no network server, and no installed model clients.
"""
from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time


BASE = Path(__file__).resolve().parents[1]


class Workspace:
    def __init__(self, app, home):
        self.app, self.home = app, home
        home.mkdir()
        self.env = dict(PATH="/usr/bin:/bin", SHELL="/bin/bash", TERM="xterm-256color",
                        LC_ALL="C.UTF-8", HOME=str(home), TMUX_TMPDIR=str(home),
                        WB_TMUX="system", WB_WORKER="1")
        self.key = hashlib.sha256(os.fsencode(app)).hexdigest()[:16]
        self.group = "tmuxx-aris-" + self.key

    def request(self, route="", *, body=None, status=None, method=None, **params):
        data = dict(method=method or ("GET" if body is None else "POST"), route="aris"+route,
                    params=params, body=body or {})
        out = subprocess.check_output(
            [sys.executable, "-I", "-B", self.app / "webapp/server.py", "rpc"],
            cwd=self.home, env=self.env, input=json.dumps(data), text=True, timeout=15)
        reply = json.loads(out)
        allowed = status if isinstance(status, tuple) else (status,)
        assert reply.get("status") in allowed, (data, reply)
        return reply.get("result")

    def tmux(self, *args, regular=False, check=True):
        group = "workbench-" + self.key if regular else self.group
        return subprocess.run(["tmux", "-L", group, *args], cwd=self.home, env=self.env,
                              capture_output=True, check=check, timeout=5, text=True).stdout.strip()

    def close(self):
        for regular in (False, True):
            self.tmux("kill-server", regular=regular, check=False)

    def screen(self, text):
        for _ in range(60):
            screen = self.tmux("capture-pane", "-t", "superaris", "-p", check=False)
            if text in screen:
                return screen
            time.sleep(.05)
        raise AssertionError((text, screen))


def exercise(a, b):
    hidden = a.home / ".hidden"
    hidden.mkdir()
    other = b.home / "other"
    other.mkdir()
    (a.home / "link").symlink_to(other)
    result = a.request("/directories")
    assert result["directories"] == [] and result["parent"] is None
    for path in (hidden, a.home / "link", a.home / "..", other):
        a.request("/directories", path=str(path), status=400)
        a.request("/directory", body=dict(parent=str(path), name="blocked"), status=400)
        a.request("/start", body=dict(path=str(path), mode="shell"), status=400)
    assert not (other / "blocked").exists()
    for name in ("", ".new", "..", "a/b", "a\\b", "a\n", " 新项目", "x"*256, None):
        a.request("/directory", body=dict(parent=str(a.home), name=name), status=400)
    a.request("/start", body=dict(mode="shell", path=str(a.home)), status=400)
    a.request("/start", body=dict(mode="shell"), status=400)
    first, second = a.home / "研究 项目 #1", a.home / "Project 2"
    for folder in (first, second):
        data = dict(parent=str(a.home), name=folder.name)
        created = a.request("/directory", body=data)
        assert created["path"] == str(folder) and created["parent"] == str(a.home)
        assert a.request("/directories", path=folder.name) == created
        a.request("/directory", body=data, status=409)
    a.tmux("new-session", "-d", "-s", "ordinary", regular=True)
    start = dict(mode="shell", path=str(first))
    assert b.request("/start", body=dict(mode="shell", path=str(other)))["bound"]
    state = a.request("/start", body=start)
    assert state["bound"] and not state["native"] and not state["configured"]
    assert state["workspace"]["path"] == str(first) and state["mode"] == "shell"
    panes = a.tmux("list-panes", "-a", "-F", "#{session_name}:#{pane_current_path}").splitlines()
    assert sorted(panes) == [f"{name}:{first}" for name in ("engineer", "main", "writer")], panes
    assert a.request("/start", body=start) == state
    a.request("/start", body=dict(mode="shell", path=str(second)), status=409)
    a.request("/start", body=dict(mode="wizard", path=str(first)), status=409)
    (first / "README.md").write_text("项目说明")
    (first / "notes.txt").symlink_to(other / "notes.txt")
    (other / "notes.txt").write_text("private")
    assert a.request("/files")["files"] == ["README.md"]
    assert a.request("/file", path="README.md")["text"] == "项目说明"
    a.request("/file", path="notes.txt", status=404)
    a.request("/file", path="../README.md", status=404)
    (first / "nested").mkdir()
    (first / "nested" / "large.txt").write_bytes(b"x"*65537)
    (first / "outside").symlink_to(other)
    preview = a.request("/file", path="nested/large.txt")
    assert preview["truncated"] and len(preview["text"]) == 65536
    a.request("/file", path="outside/notes.txt", status=404)
    a.request("/board", status=409)
    launch = first / ".aris/workbench/launch.json"
    launch.parent.mkdir(parents=True)
    launch.write_text(json.dumps(dict(session=a.group, project=str(first),
                                      roles={"main": {"harness": "codex"}})))
    a.request("/workbench", path=str(first), status=409)
    a.request("/workbench", path=str(first), body={"revision":"recent"}, method="DELETE", status=409)
    assert a.request()["configured"]
    assert a.request("/board")["project"]["path"] == str(first)
    assert "roles" in a.request("/usage")
    stopped = a.request("/stop", body={})
    assert not stopped["bound"] and not stopped["running"] and stopped["recent"] == [str(first)]
    assert not a.request("/files")["files"] and not (a.home / "herdr-called").exists()
    assert b.request()["workspace"]["path"] == str(other)
    assert b.request("/files")["files"] == ["notes.txt"]
    a.tmux("has-session", "-t", "=ordinary", regular=True)

    def start_concurrently(folder):
        return a.request("/start", body=dict(mode="shell", path=str(folder)), status=(None, 409))

    with ThreadPoolExecutor(max_workers=2) as pool:
        started = list(pool.map(start_concurrently, (first, second)))
    assert started.count(None) == 1 and a.request() in started
    a.request("/stop", body={})
    assert not (a.home / "herdr-called").exists()

    meta = second / ".aris/workbench/launch.json"
    meta.parent.mkdir(parents=True)
    meta.write_text(json.dumps(dict(session="other-workbench", project=str(second))))
    a.request("/start", body=dict(mode="wizard", path=str(second)), status=409)
    meta.unlink()
    state = a.request("/start", body=dict(mode="wizard", path=str(second)))
    assert state["native"] and state["bound"] and state["mode"] == "wizard"
    screen = a.screen("研究模式")
    assert str(second) in screen and "项目目录（" not in screen and "Choose language" not in screen
    assert not (a.home / "herdr-called").exists()
    pid = int(a.tmux("display-message", "-t", "superaris", "-p", "#{pane_pid}"))
    assert os.fsencode(a.app / "integration/host-wizard.py") in Path(f"/proc/{pid}/cmdline").read_bytes()
    os.kill(pid, signal.SIGINT)  # User cancellation during setup must not launch Herdr.
    for _ in range(10):
        if not a.request()["running"]:
            break
        time.sleep(.05)
    assert not a.request()["running"] and not (a.home / "herdr-called").exists()
    assert not a.request("/files")["files"]
    state = a.request("/start", body={})
    assert state["native"] and not state["bound"]
    a.screen("Choose language")
    assert a.request("/stop", body={})["recent"] == [str(second), str(first)]
    a.tmux("has-session", "-t", "=ordinary", regular=True)
    def remove(path, rev, status=None):
        return a.request("/workbench", method="DELETE", path=str(path), body={"revision":rev}, status=status)
    remove(first, "", 400)
    remove(other, "recent", 400)
    remove(a.home / "link", "recent", 400)
    a.request("/workbench", path=str(a.home), status=400)
    record = a.request("/workbench", path=str(first))
    launch.write_text(launch.read_text() + " ")
    remove(first, record["revision"], 409)
    assert launch.is_file()
    meta.write_text(json.dumps(dict(project=str(second),session="other")))
    remove(second, "recent", 409)
    meta.unlink()
    meta.symlink_to(launch)
    remove(second, "recent", 400)
    meta.unlink()
    assert not a.request("/workbench", path=str(second))["configured"]
    result = remove(second, "recent")
    assert result["state"]["recent"] == [str(first)] and second.is_dir()
    record = a.request("/workbench", path=str(first))
    assert record["configured"]
    original = launch.read_bytes()
    removed = remove(first, record["revision"])
    assert not removed["state"]["recent"]
    assert (Path(removed["backup"]) / "launch.json").read_bytes() == original
    assert not launch.exists() and (first / "README.md").exists()
    assert b.request()["workspace"]["path"] == str(other)
    remove(first, record["revision"], 404)
    assert not a.request("/start", body=dict(mode="wizard", path=str(first)))["configured"]
    a.screen("研究模式")
    a.request("/stop", body={})
    a.tmux("has-session", "-t", "=ordinary", regular=True)


def main():
    with tempfile.TemporaryDirectory(prefix="aris-test-") as temp:
        app = Path(temp) / "app"
        for name in ("bin", "config", "integration", "webapp", "host-v1/python"):
            shutil.copytree(BASE / name, app / name)
        herdr = app / "host-v1/bin/herdr"
        herdr.parent.mkdir()
        shutil.copy2(BASE / "host-v1/bin/superaris", herdr.parent)
        herdr.write_text('#!/bin/sh\ntouch "$HOME/herdr-called"\nexit 1\n')
        herdr.chmod(0o700)
        a, b = (Workspace(app, Path(temp) / user) for user in ("alice", "bob"))
        try:
            exercise(a, b)
        finally:
            a.close()
            b.close()
    print("ARIS project selection, shell sessions, wizard and isolation passed")


if __name__ == "__main__":
    main()
