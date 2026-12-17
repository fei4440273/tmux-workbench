"""Exercise offline layout removal against the bundled Herdr in a private HOME."""
import json
import os
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path
from unittest.mock import patch
from unittest import TestCase

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "webapp"))
from aris_layout import detach_layout

HERDR = os.environ.get("HERDR_BIN", ROOT.parent / "tmux-workbench/host-v1/bin/herdr")


def exercise(tmp):
    group = "layout-" + tmp.name
    config = tmp / "config"
    project, other = tmp / "研究 A", tmp / "B"
    project.mkdir()
    other.mkdir()
    path = config / "herdr" / "sessions" / group / "session.json"
    env = dict(HOME=str(tmp), XDG_CONFIG_HOME=str(config), XDG_RUNTIME_DIR=str(tmp),
               HERDR_CONFIG_PATH=str(ROOT / "config/herdr.toml"), PATH="/usr/bin:/bin",
               TERM="xterm-256color", LANG="C.UTF-8", SHELL="/bin/bash")
    cmd = [HERDR, "--session", group]

    def call(*args):
        return subprocess.check_output([*cmd, *args], cwd=tmp, env=env, timeout=5)

    @contextmanager
    def service():
        proc = subprocess.Popen([*cmd, "server"], cwd=tmp, env=env, stderr=subprocess.DEVNULL)
        try:
            for _ in range(100):
                if path.with_name("herdr.sock").is_socket():
                    break
                assert proc.poll() is None
                time.sleep(0.03)
            else:
                raise TimeoutError("Herdr startup")
            yield
        finally:
            try:
                call("server", "stop")
                proc.wait(timeout=5)
            finally:
                if proc.poll() is None:
                    proc.kill()
                    proc.wait()

    def create(folder):
        result = json.loads(call("workspace", "create", "--cwd", folder, "--focus"))["result"]
        return dict(host="herdr", session=group, project=str(folder),
                    workspace_id=result["workspace"]["workspace_id"])

    raises = TestCase().assertRaises
    with patch.dict(os.environ, env, clear=True):
        with service():
            a, b = create(project), create(other)
            with raises(ValueError), detach_layout(group, project, a):
                pass
        original = path.read_bytes()
        with raises(ValueError), detach_layout(group, project, dict(a, workspace_id=b["workspace_id"])):
            pass
        with raises(ValueError), detach_layout(group, project, dict(a, workspace_id=None)):
            pass
        path.rename(path.with_name("real.json"))
        path.symlink_to("real.json")
        with raises(ValueError), detach_layout(group, project, a):
            pass
        path.unlink()
        path.with_name("real.json").rename(path)
        with raises(RuntimeError), detach_layout(group, project, a):
            raise RuntimeError("simulate removal failure")
        assert path.read_bytes() == original
        with detach_layout(group, project, a) as backup:
            assert backup.read_bytes() == original and backup.stat().st_mode & 0o077 == 0
            state = json.loads(path.read_bytes())
            assert state["workspaces"] == json.loads(original)["workspaces"][1:]
            assert state["active"] == state["selected"] == 0
        with detach_layout(group, project, a) as missing:
            assert missing is None
        with service():
            panes = json.loads(call("pane", "list"))["result"]["panes"]
            assert [(p["workspace_id"], p["cwd"]) for p in panes] == [(b["workspace_id"], str(other))]
        with detach_layout(group, other, b):
            pass
        with service():
            assert json.loads(call("workspace", "list"))["result"]["workspaces"] == []


if __name__ == "__main__":
    with tempfile.TemporaryDirectory(prefix="hl-") as tmp:
        exercise(Path(tmp))
    print("Offline Herdr layout, backup, rollback, live guard and restart passed")
