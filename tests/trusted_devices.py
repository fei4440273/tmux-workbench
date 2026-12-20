"""Exercise device cookies through the HTTP API of a temporary installation.

Use Python 3.11+ to run python3 -B tests/trusted_devices.py. All state, account credentials and
server processes live under a fresh directory. Workspace provisioning is stubbed
to avoid calling Docker or accessing an installed workspace.
"""
import hashlib
import json
import os
import re
import secrets
import shutil
import socket
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing, contextmanager
from email.utils import parsedate_to_datetime
from http.client import HTTPConnection
from http.cookies import SimpleCookie
from pathlib import Path


SOURCE = Path(__file__).resolve().parents[1]
HOST = "workbench.test"
ORIGIN = "https://" + HOST
LIFETIME = 30 * 86400


class Browser:
    """Simulate the local HTTPS proxy and keep each Set-Cookie header separate."""

    def __init__(self, port):
        self.port = port
        self.cookies = {}
        self.csrf = ""

    def call(self, method, route, body=None, status=200, *, origin=ORIGIN, mime="application/json"):
        headers = {"Host": HOST, "Content-Type": mime}
        if origin:
            headers["Origin"] = origin
        if self.cookies:
            headers["Cookie"] = "; ".join(c.OutputString(attrs=[]) for c in self.cookies.values())
        if self.csrf:
            headers["X-CSRF-Token"] = self.csrf
        with closing(HTTPConnection("127.0.0.1", self.port, timeout=10)) as conn:
            conn.request(method, "/api/" + route, json.dumps(body) if body is not None else None, headers)
            response = conn.getresponse()
            data = json.loads(response.read() or b"{}")
            assert response.status == status, (method, route, response.status, data.get("error"))
            for field, value in response.getheaders():
                if field.lower() == "set-cookie":
                    for name, cookie in SimpleCookie(value).items():
                        if cookie.value and cookie["max-age"] != "0":
                            self.cookies[name] = cookie
                        else:
                            self.cookies.pop(name, None)
        return data

    def device(self):
        data = self.call("GET", "device")
        assert set(data) == {"device"}
        if data["device"] is not None:
            assert set(data["device"]) == {"username", "expires"}
        return data["device"]

    def login(self, username, password=None, remember=True):
        params = {"useDevice": True} if password is None else {"password": password, "remember": remember}
        before = int(time.time())
        data = self.call("POST", "login", dict(username=username, **params))
        self.csrf = data["csrf"]
        assert self.csrf and data["user"]["username"] == username
        assert self.call("GET", "me")["user"]["id"] == data["user"]["id"]
        device = self.device()
        if remember:
            assert device and device["username"] == username
            cookie = self.persisted_cookie()
            assert cookie["httponly"] and cookie["secure"] and cookie["samesite"].lower() == "strict"
            assert cookie["path"] == "/api/"
            expires = device["expires"]
            assert int(parsedate_to_datetime(cookie["expires"]).timestamp()) == expires
            assert expires - int(time.time()) <= int(cookie["max-age"]) <= expires - before
            if password is not None:
                assert before + LIFETIME <= expires <= int(time.time()) + LIFETIME
        else:
            assert device is None and not self.saved().cookies
        return self

    def saved(self):
        # Fresh browser process with persistent cookies only. Keep stale values
        # to check server-side revocation independently of cookie deletion.
        other = Browser(self.port)
        other.cookies = {k: v for k, v in self.cookies.items() if v["max-age"]}
        return other

    def persisted_cookie(self):
        cookie, = self.saved().cookies.values()
        return cookie

    def logout(self, forget):
        self.call("POST", "logout", {"forget": forget})
        self.csrf = ""
        self.call("GET", "me", status=401)
        assert bool(self.cookies) == (not forget)

    def revoked(self, username):
        assert self.device() is None
        self.call("POST", "login", {"username": username, "useDevice": True}, status=401)
        self.call("GET", "me", status=401)


@contextmanager
def running(server, env, pidfile):
    process = subprocess.Popen([*server, "serve"], cwd=env["HOME"], env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(200):
            if process.poll() is not None:
                raise RuntimeError("Temporary server stopped during startup")
            if pidfile.exists() and json.loads(pidfile.read_text())["pid"] == process.pid:
                break
            time.sleep(.05)
        else:
            raise TimeoutError("Temporary server failed to start")
        yield
    finally:
        process.terminate()
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            process.kill()
            process.wait()


def exercise(server, env, state, password):
    port = int(env["WB_PORT"])
    alice_password = secrets.token_urlsafe(24)
    pidfile = state / "server.json"
    with running(server, env, pidfile):
        admin = Browser(port)
        admin.revoked("admin")
        admin.call("POST", "login", {"username": "admin", "password": secrets.token_urlsafe(20),
                                     "remember": True}, status=401)
        assert not admin.cookies
        admin.login("admin", password, remember=False)
        Browser(port).call("POST", "register", {"username": "alice", "password": alice_password})
        alice_id = next(u["id"] for u in admin.call("GET", "users")["users"] if u["username"] == "alice")
        route = f"users/{alice_id}"
        admin.call("PATCH", route, {"status": "active"})
        guest = Browser(port).login("alice", alice_password)
        guest.call("POST", "logout", {"forget": True}, status=403, origin="https://other.test")
        guest.logout(forget=False)
        assert guest.device()["username"] == "alice"
        original = guest.saved()
        guest.call("POST", "login", {"username": "admin", "useDevice": True}, status=401)
        guest.call("GET", "me", status=401)
        assert guest.device()["username"] == "alice"
        # Shorten the test record so a sliding renewal cannot pass by chance.
        cutoff = int(time.time()) + 3600
        with closing(sqlite3.connect(state / "accounts.sqlite3")) as db, db:
            assert db.execute("UPDATE trusted_devices SET expires=? WHERE uid=?",
                              (cutoff, alice_id)).rowcount == 1
        print("Cookie lifetime, opt-in, keep-on-logout and account binding passed")

    with running(server, env, pidfile):
        admin.call("GET", "me", status=401)
        admin.login("admin", password, remember=False)
        assert guest.device() == {"username": "alice", "expires": cutoff}
        for kw in ({"origin": None}, {"origin": "https://other.test"}, {"mime": "text/plain"}):
            guest.call("DELETE", "device", {}, status=403, **kw)
        for origin in (None, "https://other.test"):
            guest.call("POST", "login", {"username": "alice", "useDevice": True}, status=403,
                       origin=origin)
        assert guest.device()["expires"] == cutoff
        guest.login("alice")
        assert guest.persisted_cookie().value != original.persisted_cookie().value
        assert guest.device()["expires"] == cutoff
        original.revoked("alice")
        previous = guest.saved()
        guest.logout(forget=False)
        guest.call("DELETE", "device", {})
        assert not guest.cookies and guest.device() is None
        previous.revoked("alice")
        guest.login("alice", alice_password)
        previous = guest.saved()
        guest.logout(forget=True)
        previous.revoked("alice")
        print("Restart, rotation, fixed expiry, origin checks and device removal passed")

        other = Browser(port).login("alice", alice_password)
        guest.login("alice", alice_password)
        admin.call("POST", route + "/logout", {})
        for browser in (guest, other):
            browser.revoked("alice")
        guest.login("alice", alice_password)
        previous = guest.saved()
        replacement = secrets.token_urlsafe(24)
        guest.call("POST", "password", {"current": alice_password, "password": replacement})
        previous.revoked("alice")
        guest.login("alice", replacement)
        admin.call("POST", route + "/password", {"password": alice_password})
        guest.revoked("alice")
        guest.login("alice", alice_password)
        admin.call("PATCH", route, {"status": "disabled"})
        admin.call("PATCH", route, {"status": "active"})
        guest.revoked("alice")
        print("Forced sign-out, password changes, administrative reset and disable passed")

        guest.login("alice", alice_password)
        guest.logout(forget=False)
        with closing(sqlite3.connect(state / "accounts.sqlite3")) as db, db:
            assert db.execute("UPDATE trusted_devices SET expires=? WHERE uid=?",
                              (int(time.time()) - 1, alice_id)).rowcount == 1
        guest.revoked("alice")
        admin.login("admin", password)
        admin.logout(forget=False)

    subprocess.check_output([*server, "reset"], cwd=env["HOME"], env=env, timeout=10)
    with running(server, env, pidfile):
        admin.revoked("admin")
        print("Expired device and offline admin password reset passed")


def main():
    if sys.version_info < (3, 11):
        raise SystemExit("Use Python 3.11+ as required by ./web")
    if not __debug__:
        raise RuntimeError("Run with assertions enabled")
    with tempfile.TemporaryDirectory(prefix="trusted-device-test-") as tmp:
        root = Path(tmp).resolve()
        app = root / "app"
        home = root / "home"
        home.mkdir()
        for name in ("bin", "webapp"):
            shutil.copytree(SOURCE / name, app / name)
        # Only replace provisioning in the temporary copy. HTTP, auth, password
        # hashing, cookie handling, SQLite and account management are all real.
        (app / "webapp/workspaces.py").write_text("""
class WorkspaceError(Exception):
    pass
class Workspaces:
    def __init__(self, *args):
        pass
    async def ensure(self, user):
        pass
    async def stop(self, uid, remove=False):
        pass
""")
        key = hashlib.sha256(os.fsencode(app)).hexdigest()[:16]
        state = root / "state"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            port = listener.getsockname()[1]
        env = dict(HOME=str(home), XDG_STATE_HOME=str(state), WB_PORT=str(port), WB_ORIGIN=ORIGIN,
                   WB_MULTIUSER="1", WB_WORKER_ROOT=str(root / "worker"), WB_TMUX="system",
                   PATH="/usr/bin:/bin", TMUX_TMPDIR=str(root), LANG="C.UTF-8", SHELL="/bin/bash")
        server = [sys.executable, "-I", "-B", str(app / "webapp/server.py")]
        init = subprocess.check_output([*server, "init"], cwd=home, env=env, text=True, timeout=10)
        password = re.search(r"初始密码\s+(\S+)", init)[1]
        exercise(server, env, state / "tmux-web" / key, password)


if __name__ == "__main__":
    main()
