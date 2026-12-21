"""Exercise the real account API and Docker terminals in a temporary installation.

Run with Python 3.12 and websocket-client after building the workspace image.
No existing account, home, installation key, Web port or tmux socket is reused.
"""

import hashlib
import base64
import json
import os
import re
import secrets
import shutil
import socket
import subprocess
import sys
import tempfile
import time
from contextlib import contextmanager
from http.client import HTTPConnection
from http.cookies import SimpleCookie
from pathlib import Path
from urllib.parse import urlencode

import websocket


SOURCE = Path(__file__).resolve().parents[1]
RUNTIME = os.getenv("WB_WORKER_ROOT", str(Path.home() / "access/workspace-runtime"))
SESSIONS = "sessions?target=local"


class Client:
    def __init__(self, port):
        self.port = port
        self.origin = f"http://127.0.0.1:{port}"
        self.cookie = self.csrf = ""

    def call(self, method, path, data=None, expected=(200, 201, 204)):
        headers = {"Origin": self.origin, "Content-Type": "application/json"}
        if self.cookie:
            headers["Cookie"] = self.cookie
        if self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        connection = HTTPConnection("127.0.0.1", self.port, timeout=90)
        try:
            body = json.dumps(data).encode() if data is not None else None
            connection.request(method, "/api/" + path, body=body, headers=headers)
            response = connection.getresponse()
            value = json.loads(response.read() or b"{}")
            if response.status not in expected:
                raise AssertionError(
                    f"{method} {path} expected {expected}, got {response.status} "
                    f"{value.get('error', '')}"
                )
            if response.getheader("Set-Cookie"):
                cookies = SimpleCookie(response.getheader("Set-Cookie"))
                self.cookie = "; ".join(f"{k}={v.value}" for k, v in cookies.items())
            return value
        finally:
            connection.close()

    def login(self, username, password, role="user"):
        value = self.call("POST", "login", {"username": username, "password": password})
        self.csrf = value["csrf"]
        assert self.cookie and self.csrf
        assert value["user"]["username"] == username and value["user"]["role"] == role
        assert self.call("GET", "me")["user"]["id"] == value["user"]["id"]
        return self

    def sessions(self):
        return {item["name"]: item["id"] for item in self.call("GET", SESSIONS)["sessions"]}

    def create(self, name):
        return self.call("POST", SESSIONS, {"name": name})["session"]["id"]

    @contextmanager
    def upload(self, session, path, name, size, *, csrf=None):
        ws = websocket.create_connection(
            f"ws://127.0.0.1:{self.port}/upload", cookie=self.cookie, origin=self.origin,
            timeout=15, http_no_proxy=["127.0.0.1"]
        )
        try:
            ws.send(json.dumps(dict(session=session, path=str(path), name=name, size=size,
                                    csrf=self.csrf if csrf is None else csrf)))
            yield ws
        finally:
            ws.close()

    def send_file(self, session, path, name, data):
        with self.upload(session, path, name, len(data)) as ws:
            assert json.loads(ws.recv())["received"] == 0
            chunk = 256 * 1024
            for start in range(0, len(data), chunk):
                ws.send_binary(data[start:start + chunk])
                assert json.loads(ws.recv())["received"] == min(start + chunk, len(data))
            ws.send("finish")
            result = json.loads(ws.recv())
            assert result["done"] and result["name"] == name and result["size"] == len(data)

    @contextmanager
    def terminal(self, sid, *, aris=False):
        kind = "aris-terminal" if aris else "terminal"
        query = urlencode(dict(role=sid, csrf=self.csrf, cols=150, rows=36) if aris else
                          dict(target="local", id=sid, csrf=self.csrf))
        ws = websocket.create_connection(
            f"ws://127.0.0.1:{self.port}/{kind}?{query}",
            cookie=self.cookie, origin=self.origin, timeout=15, http_no_proxy=["127.0.0.1"]
        )
        try:
            ws.send(json.dumps(dict(type="resize", cols=150, rows=36)))
            # The WebSocket handshake precedes tmux switching the PTY into raw mode.
            while True:
                raw = ws.recv()
                assert raw, "Terminal closed before tmux attached"
                if "\x1b[?100" in json.loads(raw).get("data", ""):
                    break
            yield ws
        finally:
            ws.close()


def shell_check(ws, command):
    # Build the expected word inside the shell so echoing input cannot satisfy the test.
    marker = secrets.token_hex(5)
    line = f"({command}) && printf 'PASS_%s\\n' {marker} || printf 'FAIL_%s\\n' {marker}\r"
    ws.send(json.dumps(dict(type="input", data=line)))
    deadline = time.monotonic() + 15
    output = ""
    while time.monotonic() < deadline:
        message = ws.recv()
        if not message:
            raise AssertionError("Shell disconnected before command completed")
        output = (output + json.loads(message).get("data", ""))[-8192:]
        if "PASS_" + marker in output:
            return
        if "FAIL_" + marker in output:
            raise AssertionError(f"Failed shell check: {command}")
    raise AssertionError(f"No shell result for {command}")


def closed(ws):
    ws.settimeout(5)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        try:
            if not ws.recv():
                return
        except websocket.WebSocketConnectionClosedException:
            return
    raise AssertionError("WebSocket still open after revocation")


def uploads_clean(folder, expected):
    # A disconnected upload worker needs time to remove its temporary file.
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        if {p.name for p in folder.iterdir()} == expected:
            return
        time.sleep(0.05)
    raise AssertionError(f"Unexpected upload files: {sorted(p.name for p in folder.iterdir())}")


def check_uploads(admin, sid, home):
    folder = home / "项目 01"
    folder.mkdir()
    (folder / "link").symlink_to(home, target_is_directory=True)
    admin.send_file(sid, folder, "empty.txt", b"")
    assert (folder / "empty.txt").read_bytes() == b""
    for change in (dict(csrf="invalid"), dict(name=""), dict(name=".hidden"), dict(name="../escape.txt"),
                   dict(path=folder / "link"), dict(path=home.parent),
                   dict(name="empty.txt"), dict(size=2 * 1024**3 + 1)):
        meta = dict(session=sid, path=folder, name="case.txt", size=1)
        with admin.upload(**(meta | change)) as ws:
            assert json.loads(ws.recv()).get("error"), change
    for data in (b"a", b"abc", b"x" * (256 * 1024 + 1)):
        with admin.upload(sid, folder, "invalid.bin", 2) as ws:
            assert json.loads(ws.recv())["received"] == 0
            ws.send_binary(data)
            if len(data) < 2:
                assert json.loads(ws.recv())["received"] == len(data)
                ws.send("finish")
            assert json.loads(ws.recv()).get("error")
    # A complete byte stream without an explicit finish is still a cancellation.
    with admin.upload(sid, folder, "cancelled.bin", 3) as ws:
        assert json.loads(ws.recv())["received"] == 0
        ws.send_binary(b"abc")
        assert json.loads(ws.recv())["received"] == 3
        assert not (folder / "cancelled.bin").exists()
    # A file created after the preflight check must never be overwritten.
    with admin.upload(sid, folder, "race.txt", 1) as ws:
        assert json.loads(ws.recv())["received"] == 0
        ws.send_binary(b"x")
        assert json.loads(ws.recv())["received"] == 1
        (folder / "race.txt").write_bytes(b"original")
        ws.send("finish")
        assert json.loads(ws.recv()).get("error")
        assert (folder / "race.txt").read_bytes() == b"original"
    uploads_clean(folder, {"link", "empty.txt", "race.txt"})
    print("Upload limits, CSRF, directory boundaries, cancellation and collision checks passed", flush=True)


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True, timeout=45).splitlines()


def resources(network):
    # The exact installation key is computed from this run's random directory.
    names = re.compile(re.escape(network) + r"-u[0-9]+")
    containers = [name for name in docker("ps", "-a", "--format", "{{.Names}}")
                  if names.fullmatch(name)]
    volumes = [name for name in docker("volume", "ls", "-q")
               if name.endswith("-home") and names.fullmatch(name[:-5])]
    networks = [name for name in docker("network", "ls", "--format", "{{.Name}}")
                if name == network]
    return containers, volumes, networks


def cleanup(network):
    containers, volumes, networks = resources(network)
    if containers:
        docker("rm", "-f", *containers)
    if volumes:
        docker("volume", "rm", *volumes)
    if networks:
        docker("network", "rm", *networks)
    assert not any(resources(network)), "Temporary Docker objects remain"


@contextmanager
def run_server(server, env, pidfile):
    process = subprocess.Popen([*server, "serve"], env=env, stdout=subprocess.DEVNULL)
    try:
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline:
            if process.poll() is not None:
                raise RuntimeError("Test server stopped during startup")
            if pidfile.exists() and json.loads(pidfile.read_text())["pid"] == process.pid:
                break
            time.sleep(0.05)
        else:
            raise TimeoutError("Test server did not start")
        yield
    finally:
        process.terminate()
        try:
            process.wait(timeout=8)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def exercise(server, env, pidfile, admin_pass, network):
    port = int(env["WB_PORT"])
    alice_pass, bob_pass = secrets.token_urlsafe(24), secrets.token_urlsafe(24)
    new_pass = secrets.token_urlsafe(24)

    def deny(name, password):
        Client(port).call("POST", "login", dict(username=name, password=password), (401, 403))

    with run_server(server, env, pidfile):
        admin = Client(port).login("admin", admin_pass, "admin")
        for name, password in [("alice", alice_pass), ("bob", bob_pass)]:
            Client(port).call("POST", "register", dict(username=name, password=password, note=name))
            deny(name, password)
        Client(port).call("POST", "register", dict(username="denied", password=new_pass))
        rejected = next(u for u in admin.call("GET", "users")["users"] if u["username"] == "denied")
        admin.call("PATCH", f"users/{rejected['id']}", {"status": "rejected"})
        deny("denied", new_pass)
        admin.call("DELETE", f"users/{rejected['id']}")
        rows = admin.call("GET", "users")["users"]
        users = {row["username"]: row for row in rows}
        assert all(users[name]["status"] == "pending" for name in ("alice", "bob"))
        assert all(not {"salt", "password", "digest"}.intersection(row) for row in rows)
        a, b = ("users/" + str(users[name]["id"]) for name in ("alice", "bob"))
        assert not any(resources(network)[:2]), "Pending accounts provisioned too early"
        print("Registration and pending-login checks passed", flush=True)
        for path in (a, b):
            admin.call("PATCH", path, {"status": "active"})
        alice = Client(port).login("alice", alice_pass)
        bob = Client(port).login("bob", bob_pass)
        alice.call("GET", "users", expected=(403,))
        alice.call("PATCH", b, {"status": "disabled"}, (403,))
        alice.call("POST", b + "/password", {"password": new_pass}, (403,))
        bob.call("POST", a + "/logout", {}, (403,))
        print("Approval and admin-only actions passed", flush=True)

        assert not admin.sessions() and not alice.sessions() and not bob.sessions()
        admin_sid = admin.create("shared")
        alice_sid = alice.create("shared")
        bob_sid = bob.create("shared")
        alice.create("private")
        assert set(alice.sessions()) == {"shared", "private"}
        assert set(admin.sessions()) == set(bob.sessions()) == {"shared"}
        check_uploads(admin, admin_sid, Path(env["HOME"]))
        for client, names in [(admin, {"admin", "alice", "bob"}),(alice, {"alice"}),(bob, {"bob"})]:
            report = client.call("GET", "resources")
            assert {row["username"] for row in report["users"]} == names
            assert report["cores"] > 0 and report["memory"] > 0 and report["disk"] > 0
        print("Account visibility and resource metrics passed", flush=True)
        with admin.terminal(admin_sid) as host, alice.terminal(alice_sid) as wa, bob.terminal(bob_sid) as wb:
            shell_check(host, 'echo admin > "$HOME/marker"')
            shell_check(wa, 'test "$(id -u)" != 0 && test ! -e "$HOME/marker" && echo alice > "$HOME/marker"')
            shell_check(wb, 'test "$(id -u)" != 0 && test ! -e "$HOME/marker" && echo bob > "$HOME/marker"')
            shell_check(wa, 'grep -qx alice "$HOME/marker" && test "$(whoami)" = phl && test ! -e /var/run/docker.sock')
            shell_check(wb, 'test "$(whoami)" = phl && test "$HOME" = /home/phl && test ! -e /home/phl/.owners')
            for client, sid, name in ((alice, alice_sid, "alice"), (bob, bob_sid, "bob")):
                listing = client.call("POST", "documents", dict(session=sid))
                assert listing["path"] == "/home/phl"
                folder = Path(env["WB_WORKSPACE_ROOT"]) / f"{name}-{users[name]['id']}"
                binary = bytes(range(256)) * 1024 + name.encode()
                client.send_file(sid, listing["path"], "本地 数据.bin", binary)
                assert (folder / "本地 数据.bin").read_bytes() == binary
                payload = name.encode() * 380000
                (folder / "结果.txt").write_bytes(payload)
                query = dict(session=sid, path="结果.txt")
                part = client.call("POST", "documents", query)
                head = base64.b64decode(part["data"])
                query.update(offset=len(head), revision=part["revision"])
                tail = client.call("POST", "documents", query)
                assert len(head) < len(payload) and head + base64.b64decode(tail["data"]) == payload
                (folder / "结果.txt").write_text("updated")
                client.call("POST", "documents", query, (409,))
            print("Isolated multi-chunk document reads and revision checks passed", flush=True)
            for name in ("alice", "bob"):
                uid = users[name]["id"]
                container = network + "-u" + str(uid)
                folder = Path(env["WB_WORKSPACE_ROOT"]) / f"{name}-{uid}"
                assert (folder / "marker").read_text().strip() == name
                assert folder.stat().st_uid == (folder / "marker").stat().st_uid == 1000
                cfg = json.loads("\n".join(docker("inspect", container)))[0]
                limits = cfg["HostConfig"]
                assert not any(limits[k] for k in ("NanoCpus","CpuQuota","CpusetCpus","Memory"))
                assert not limits.get("PidsLimit") or limits["PidsLimit"] == -1
                assert docker("exec", container, "id", "-u") == ["1000"]
                assert docker("exec", container, "id", "-G") == ["1000"]
                assert docker("exec", container, "nproc") == [str(len(os.sched_getaffinity(0)))]
                assert docker("exec", container, "bash", "-c", "! getent passwd alice && ! getent passwd bob") == []
                print("Container", uid, "nproc", docker("exec", container, "nproc"),
                      docker("exec", container, "python3", "/opt/workbench/integration/runtime/gpu-check.py"), flush=True)
            shell_check(host, 'grep -qx admin "$HOME/marker"')
            print("Independent tmux sessions, WebSocket I/O and home directories passed", flush=True)
            for user, name in ((alice, "alice"), (bob, "bob")):
                project = user.call("POST", "aris/directory", dict(parent="/home/phl", name="研究 01"))["path"]
                assert project == "/home/phl/研究 01"
                state = user.call("POST", "aris/start", dict(mode="shell", path=project))
                assert state["mode"] == "shell" and state["workspace"]["path"] == project
                with user.terminal("main", aris=True) as aris:
                    shell_check(aris, f"""test "$PWD" = '{project}' && echo {name} > data.md""")
                user.send_file("aris", project, "上传.md", name.encode())
            for user, name in ((alice, "alice"), (bob, "bob")):
                assert user.call("GET", "aris/file?" + urlencode({"path": "上传.md"}))["text"] == name
                assert user.call("GET", "aris/file?path=data.md")["text"].strip() == name
                report = user.call("POST", "documents", dict(session="aris", path="data.md"))
                assert base64.b64decode(report["data"]).decode().strip() == name
                assert not user.call("POST", "aris/stop", {})["running"]
                assert user.call("GET", "aris")["recent"] == [project]
                assert "shared" in user.sessions()
            print("Two independent ARIS projects with the same path and name passed", flush=True)
            upload_folder = Path(env["WB_WORKSPACE_ROOT"]) / f"alice-{users['alice']['id']}" / "pending"
            upload_folder.mkdir()
            with alice.upload(alice_sid, "/home/phl/pending", "revoked.txt", 2) as ws:
                assert json.loads(ws.recv())["received"] == 0
                ws.send_binary(b"x")
                assert json.loads(ws.recv())["received"] == 1
                admin.call("POST", a + "/logout", {})
                closed(ws)
            uploads_clean(upload_folder, set())
            print("Isolated terminal and ARIS uploads, binary chunks and logout cleanup passed", flush=True)
            closed(wa)
            alice.call("GET", "me", expected=(401,))
            alice = Client(port).login("alice", alice_pass)
            assert set(alice.sessions()) == {"shared", "private"}
            admin.call("POST", a + "/password", {"password": new_pass})
            alice.call("GET", "me", expected=(401,))
            deny("alice", alice_pass)
            alice = Client(port).login("alice", new_pass)
            shell_check(wb, 'grep -qx bob "$HOME/marker"')
            admin.call("PATCH", b, {"status": "disabled"})
            closed(wb)
            bob.call("GET", "me", expected=(401,))
            deny("bob", bob_pass)
            assert "private" in alice.sessions()
        admin.call("DELETE", f"sessions/{admin_sid}?target=local")
        print("Forced logout, reset and disable passed", flush=True)

    with run_server(server, env, pidfile):
        admin = Client(port).login("admin", admin_pass, "admin")
        deny("bob", bob_pass)
        alice = Client(port).login("alice", new_pass)
        admin.call("PATCH", b, {"status": "active"})
        bob = Client(port).login("bob", bob_pass)
        with bob.terminal(bob.create("resumed")) as wb:
            shell_check(wb, 'grep -qx bob "$HOME/marker"')
        replacement = secrets.token_urlsafe(24)
        alice.call("POST", "password", {"current": new_pass, "password": replacement})
        alice.call("GET", "me", expected=(401,))
        Client(port).login("alice", replacement)
        assert bob.call("GET", "me")["user"]["username"] == "bob"
        for path in (a, b):
            admin.call("PATCH", path, {"status": "disabled"})
            admin.call("DELETE", path)
        assert {row["username"] for row in admin.call("GET", "users")["users"]} == {"admin"}
        Client(port).call("POST", "register", dict(username="alice", password=new_pass))
        new_id = next(row["id"] for row in admin.call("GET", "users")["users"] if row["username"] == "alice")
        assert f"users/{new_id}" != a
        admin.call("PATCH", f"users/{new_id}", {"status":"active"})
        second = Client(port).login("alice", new_pass)
        with second.terminal(second.create("fresh")) as ws:
            shell_check(ws, 'test ! -e "$HOME/marker"')
        print("Restart, restore, persistent files, own password and deletion passed", flush=True)


def main():
    if not __debug__:
        raise RuntimeError("Assertions must be enabled")
    with tempfile.TemporaryDirectory(prefix="twb-test-") as directory:
        root = Path(directory).resolve()
        app, home, state = root / "app", root / "home", root / "state"
        home.mkdir()
        for name in ("webapp", "bin", "config", "integration"):
            shutil.copytree(SOURCE / name, app / name)
        key = hashlib.sha256(os.fsencode(app)).hexdigest()[:16]
        network = "twb-" + key
        if any(resources(network)):
            raise RuntimeError("Unexpected pre-existing Docker objects for test key")
        with socket.socket() as sock:
            sock.bind(("127.0.0.1", 0))
            port = sock.getsockname()[1]
        env = dict(HOME=str(home), XDG_STATE_HOME=str(state), WB_PORT=str(port),
                   WB_MULTIUSER="1", WB_WORKSPACE_ROOT=str(root / "workspaces"), WB_WORKER_ROOT=RUNTIME, WB_TMUX="system",
                   TERM="xterm-256color", SHELL="/bin/bash", LANG="C.UTF-8",
                   PATH="/usr/local/bin:/usr/bin:/bin", TMUX_TMPDIR=str(root))
        server = [sys.executable, "-I", "-B", str(app / "webapp/server.py")]
        pidfile = state / "tmux-web" / key / "server.json"
        print("Isolated test key", key, flush=True)
        try:
            init = subprocess.check_output([*server, "init"], env=env, text=True)
            password = re.search(r"初始密码\s+(\S+)", init)[1]
            exercise(server, env, pidfile, password, network)
        finally:
            for group in ("workbench", "tmuxx-aris"):
                subprocess.run(["tmux", "-L", group + "-" + key, "kill-server"], env=env,
                               stderr=subprocess.DEVNULL)
            cleanup(network)
            print("Temporary workspace cleanup passed", flush=True)


if __name__ == "__main__":
    main()
