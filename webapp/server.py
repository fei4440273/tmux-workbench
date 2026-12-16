"""Single-user web front end for the private tmux instances in this installation."""

import asyncio
import codecs
import fcntl
import getpass
import hashlib
import hmac
import json
import os
from pathlib import Path
import pty
import re
import secrets
import signal
import socket
import struct
import subprocess
import sys
import termios
import time

WEB = Path(__file__).resolve().parent
BASE = WEB.parent
sys.path.insert(0, str(WEB / "vendor"))
import tornado.web as web
from tornado.websocket import WebSocketHandler, WebSocketClosedError

os.umask(0o077)
KEY = hashlib.sha256(os.fsencode(BASE)).hexdigest()[:16]
HOME = Path.home()
ROOT = Path(os.getenv("WB_ROOT", HOME)).expanduser().resolve()
STATE = Path(os.getenv("XDG_STATE_HOME") or HOME / ".local/state") / "tmux-web" / KEY
STATE.mkdir(mode=0o700, parents=True, exist_ok=True)
PASSWD = STATE / "password.json"
PID = STATE / "server.json"
BOUND = STATE / "project"
LOG = STATE / "web.log"
COOKIE = "wb_" + KEY
ADMIN = dict(id=1, username="admin", role="admin", status="active")
ACCOUNT = getpass.getuser()
HOST = socket.gethostname()
TARGET = dict(id="local", label=f"{ACCOUNT}@{HOST}")
GROUP = "tmuxx-aris-" + KEY
TOOLS = BASE / "host-v1"
TMUX = [str(BASE / "bin/tmux"), "-L", "workbench-" + KEY, "-f", str(BASE / "config/tmux.conf")]
ARIS = [TMUX[0], "-L", GROUP, "-f", str(BASE / "integration/tmux-web.conf")]
ENV = {
    k: v
    for k, v in os.environ.items()
    if k
    not in {
        "TMUX",
        "TMUX_PANE",
        "PYTHONPATH",
        "PYTHONHOME",
        "LD_PRELOAD",
        "LD_LIBRARY_PATH",
        "TERM_PROGRAM",
    }
}
ENV.update(
    PATH=f"{TOOLS}/bin:{BASE}/bin:{os.environ['PATH']}",
    TERM="xterm-256color",
    COLORTERM="truecolor",
    LANG="C.UTF-8",
    LC_ALL="C.UTF-8",
    SUPERARIS_ARIS_REPO=str(TOOLS / "aris"),
    PYTHONDONTWRITEBYTECODE="1",
    PYTHONSAFEPATH="1",
    TMUXX_PROJECT_ROOT=str(ROOT),
    TMUXX_WORKBENCH_SESSION=GROUP,
    TMUXX_WORKBENCH_STATE=str(BOUND),
)
if not (Path(ENV.get("XDG_CONFIG_HOME") or HOME / ".config") / "herdr/config.toml").exists():
    ENV.setdefault("HERDR_CONFIG_PATH", str(BASE / "config/herdr.toml"))
PORT = int(os.getenv("WB_PORT", "47474"))
if not 1 <= PORT <= 65535:
    sys.exit("WB_PORT 需要在 1 到 65535 之间")
ORIGIN = os.getenv("WB_ORIGIN", "").rstrip("/")
if ORIGIN and not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", ORIGIN):
    sys.exit("WB_ORIGIN 须为 https://域名 或 https://域名:端口")
LOGINS = {}
CLIENTS = set()
FAILED = []
LOCK = asyncio.Lock()


def save(path, value):
    tmp = path.with_suffix(".tmp")
    tmp.write_text(json.dumps(value))
    tmp.replace(path)


def hash_password(password, salt):
    return hashlib.scrypt(
        password.encode(), salt=bytes.fromhex(salt), n=2**15, r=8, p=2, maxmem=96 * 1024 * 1024, dklen=32
    ).hex()


def set_password(password):
    salt = secrets.token_hex(24)
    save(PASSWD, dict(salt=salt, digest=hash_password(password, salt)))


def matches(password):
    entry = json.loads(PASSWD.read_text())
    return hmac.compare_digest(hash_password(password, entry["salt"]), entry["digest"])


def reset():
    password = secrets.token_urlsafe(18)
    set_password(password)
    print("管理员 admin，初始密码", password, flush=True)
    print("密码只显示一次，请登录后修改。", flush=True)


def allowed(req):
    host = req.host
    origin = req.headers.get("Origin")
    if ORIGIN:
        return "https://" + host == ORIGIN and origin in (None, ORIGIN)
    return re.fullmatch(r"(?:127\.0\.0\.1|localhost|\[::1\])(?::[0-9]+)?", host) and origin in (
        None,
        "http://" + host,
    )


def revoke(token):
    LOGINS.pop(token, None)
    for c in list(CLIENTS):
        if c.token == token:
            c.close(4001, "logged out")


def expire():
    for token, entry in list(LOGINS.items()):
        if time.monotonic() >= entry[1]:
            revoke(token)


def authorized(token, csrf=None):
    expire()
    return token in LOGINS and (
        csrf is None or secrets.compare_digest(LOGINS[token][0].encode(), csrf.encode())
    )


def require(test, msg="请求参数错误", code=400):
    if not test:
        raise web.HTTPError(code, reason=msg)


async def command(*args, check=True, env=ENV, timeout=10):
    proc = await asyncio.create_subprocess_exec(
        *args,
        env=env,
        cwd=ROOT,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )
    try:
        out, err = await asyncio.wait_for(proc.communicate(), timeout)
    except asyncio.TimeoutError:
        if proc.returncode is None:
            proc.kill()
        await proc.wait()
        raise web.HTTPError(504, reason="本机命令超时")
    if proc.returncode:
        if not check:
            return None
        msg = err.decode(errors="replace").strip()[:240]
        raise web.HTTPError(409, reason=msg or "操作未完成，请刷新后重试")
    return out.decode(errors="replace").strip()


async def sessions():
    fmt = "#{session_id}\t#{pid}\t#{session_created}\t#{session_windows}\t#{session_attached}\t#{session_name}"
    out = await command(*TMUX, "list-sessions", "-F", fmt, check=False)
    rows = []
    for line in (out or "").splitlines():
        parts = line.split("\t", 5)
        if len(parts) == 6:
            sid, pid, created, windows, attached, name = parts
            rows.append(
                dict(
                    id=sid,
                    key=f"{pid}:{sid}:{created}",
                    name=name,
                    windows=int(windows),
                    attached=int(attached),
                    created=int(created),
                )
            )
    return rows


async def session_by_id(sid):
    item = next((s for s in await sessions() if s["id"] == sid), None)
    require(item, "会话已经结束", 404)
    return item


def project():
    if BOUND.is_file():
        path = Path(BOUND.read_text()).resolve()
        if path.is_relative_to(ROOT) and path.is_dir():
            return path
    return None


def binding(path):
    if path:
        meta = (path / ".aris/workbench/launch.json").resolve()
        if meta.is_relative_to(path) and meta.is_file():
            try:
                info = json.loads(meta.read_text())
                if info.get("session") == GROUP:
                    return info
            except (OSError, ValueError, AttributeError):
                pass
    return {}


async def aris_state():
    path = project()
    names = (
        await command(*ARIS, "list-sessions", "-F", "#{session_name}", check=False) or ""
    ).splitlines()
    roles = {k: dict(harness=v.get("harness")) for k, v in binding(path).get("roles", {}).items()}
    return dict(
        enabled=True,
        native=True,
        running=bool(names),
        roles=roles,
        workspace=dict(account=ACCOUNT, host=HOST, path=str(path or ROOT)),
    )


async def aris_session(role):
    require(role in ("main", "engineer", "writer", "superaris"))
    if await command(*ARIS, "has-session", "-t", "=" + role, check=False) is not None:
        return
    args = [
        *ARIS,
        "new-session",
        "-d",
        "-s",
        role,
        "-c",
        str(project() or ROOT),
        "-x",
        "140",
        "-y",
        "42",
    ]
    if role == "superaris":
        args += [sys.executable, "-B", str(BASE / "integration/host-wizard.py")]
    await command(*args, env=dict(ENV, PYTHONPATH=str(TOOLS / "python")))


async def aris_action(action):
    async with LOCK:
        if action == "start":
            await aris_session("superaris")
        elif action == "stop":
            await command(*ARIS, "kill-server", check=False)
            path = project()
            if binding(path):
                await command(
                    str(TOOLS / "bin/superaris"), "receiver", str(path), "--action", "stop", check=False
                )
            await command(str(TOOLS / "bin/herdr"), "--session", GROUP, "server", "stop", check=False)
            BOUND.unlink(missing_ok=True)
        else:
            raise web.HTTPError(404)
        return await aris_state()


def files(path):
    if not path or path in (HOME, BASE, Path("/")):
        return {}
    result = {}
    for index, (current, dirs, names) in enumerate(os.walk(path)):
        if index >= 150:
            break
        parent = Path(current)
        depth = len(parent.relative_to(path).parts)
        dirs[:] = sorted(
            d
            for d in dirs
            if not d.startswith(".") and d not in ("node_modules", "__pycache__", "venv") and depth < 4
        )[:24]
        for name in sorted(names):
            item = parent / name
            if (
                name.startswith(".")
                or item.is_symlink()
                or item.suffix.lower()
                not in {
                    ".txt",
                    ".md",
                    ".json",
                    ".csv",
                    ".tex",
                    ".log",
                    ".py",
                    ".html",
                    ".yaml",
                    ".yml",
                    ".tsv",
                    ".rst",
                }
            ):
                continue
            if item.is_file() and item.resolve().is_relative_to(path):
                result[str(item.relative_to(path))] = item
            if len(result) >= 250:
                return result
    return result


class Base(web.RequestHandler):
    def set_default_headers(self):
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data:; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
        )

    def prepare(self):
        require(allowed(self.request), "请使用本机地址或指定的 HTTPS 域名", 403)

    def send_error(self, status_code=500, **kwargs):
        if self._finished:
            return
        self.set_status(status_code)
        err = kwargs.get("exc_info", (None, None))[1]
        self.finish({"error": getattr(err, "reason", None) or "请求失败，请查看服务日志"})


class Static(Base):
    def get(self, name):
        path = (
            WEB
            / "static"
            / (
                {"": "index.html", "aris": "superaris.html", "superaris": "superaris.html"}.get(
                    name, name
                )
            )
        )
        content = path.read_bytes()
        if name == "style.css":
            content += b"\n.switch-auth,#users-button{display:none!important}\n"
        if name == "":
            content = content.replace(
                "仅限已获授权的用户访问".encode(), "单机版 · 使用启动时生成的管理员账号".encode()
            )
        self.set_header(
            "Content-Type",
            {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}[path.suffix]
            + "; charset=utf-8",
        )
        self.finish(content)


class Api(Base):
    async def handle(self, route):
        method = self.request.method
        token = self.get_cookie(COOKIE, "")
        try:
            body = json.loads(self.request.body or b"{}")
        except (ValueError, UnicodeError):
            raise web.HTTPError(400, reason="无效的请求")
        require(isinstance(body, dict))
        if route == "login" and method == "POST":
            require(self.request.headers.get("Content-Type", "").startswith("application/json"))
            now = time.monotonic()
            FAILED[:] = [t for t in FAILED if now - t < 60]
            require(len(FAILED) < 8, "登录尝试过多，请稍后再试", 429)
            password = body.get("password")
            require(isinstance(password, str) and len(password) <= 512)
            if not matches(password) or body.get("username") != ADMIN["username"]:
                FAILED.append(now)
                raise web.HTTPError(401, reason="用户名或密码错误")
            revoke(token)
            token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
            LOGINS[token] = (csrf, now + 12 * 3600)
            self.set_cookie(
                COOKIE, token, httponly=True, samesite="Strict", secure=bool(ORIGIN), path="/"
            )
            return self.finish(dict(user=ADMIN, csrf=csrf))
        if route == "register":
            raise web.HTTPError(403, reason="单机版仅使用本机管理员账号")
        require(authorized(token), "请登录", 401)
        if method != "GET":
            require(
                authorized(token, self.request.headers.get("X-CSRF-Token", "")),
                "登录状态已变化，请刷新",
                403,
            )
        if (method, route) == ("GET", "me"):
            response = dict(user=ADMIN, csrf=LOGINS[token][0])
        elif (method, route) == ("POST", "logout"):
            revoke(token)
            self.clear_cookie(COOKIE)
            response = {}
        elif (method, route) == ("POST", "password"):
            current, new = body.get("current"), body.get("password")
            require(isinstance(current, str) and matches(current), "当前密码错误")
            require(isinstance(new, str) and 12 <= len(new) <= 512, "新密码长度应为 12 到 512 位")
            set_password(new)
            for active in list(LOGINS):
                revoke(active)
            self.clear_cookie(COOKIE)
            response = {}
        elif (method, route) == ("GET", "targets"):
            response = dict(targets=[TARGET])
        elif (method, route) == ("GET", "users"):
            response = dict(users=[ADMIN])
        elif route == "sessions" or route.startswith("sessions/"):
            require(self.get_query_argument("target", "") == "local")
            if method == "GET" and route == "sessions":
                response = dict(sessions=await sessions())
            elif method == "POST" and route == "sessions":
                name = body.get("name")
                require(
                    isinstance(name, str) and re.fullmatch(r"[\w][\w -]{0,63}", name),
                    "名称须以文字、数字或下划线开头，仅可包含文字、数字、空格、下划线、短横线",
                )
                ident = await command(
                    *TMUX,
                    "new-session",
                    "-d",
                    "-P",
                    "-F",
                    "#{session_id}",
                    "-s",
                    name,
                    "-c",
                    str(ROOT),
                    "-x",
                    "120",
                    "-y",
                    "36",
                )
                response = dict(session=await session_by_id(ident))
            elif method == "DELETE" and route.startswith("sessions/"):
                sid = route.split("/", 1)[1]
                await session_by_id(sid)
                await command(*TMUX, "kill-session", "-t", sid)
                response = {}
            else:
                raise web.HTTPError(405)
        elif route == "aris" and method == "GET":
            response = await aris_state()
        elif route.startswith("aris/") and method == "POST":
            response = await aris_action(route[5:])
        elif route.startswith("aris/") and method == "GET":
            path = project()
            if route == "aris/projects":
                response = dict(projects=["."])
            elif route == "aris/files":
                response = dict(files=list(files(path)))
            elif route == "aris/file":
                item = files(path).get(self.get_query_argument("path", ""))
                require(item, "文件已变化", 404)
                with item.open("rb") as f:
                    raw = f.read(65537)
                response = dict(
                    text=raw[:65536].decode(errors="replace"),
                    truncated=len(raw) > 65536,
                    absolutePath=str(item),
                )
            elif route in ("aris/board", "aris/usage"):
                require(self.get_query_argument("project", ".") == ".")
                require(binding(path), "请先在 SuperARIS 向导中启动项目", 409)
                args = ["board"] if route == "aris/board" else ["usage", "--by-role", "--hours", "24"]
                out = await command(str(TOOLS / "bin/superaris"), *args, str(path), "--json", timeout=30)
                response = json.loads(out)
            else:
                raise web.HTTPError(404)
        else:
            raise web.HTTPError(404)
        self.finish(response)

    get = post = delete = handle


class Terminal(WebSocketHandler):
    fd = proc = token = None

    def check_origin(self, origin):
        return allowed(self.request)

    async def open(self, kind):
        self.token = self.get_cookie(COOKIE, "")
        if not (
            allowed(self.request)
            and self.request.headers.get("Origin")
            and authorized(self.token, self.get_query_argument("csrf", ""))
        ):
            self.close(4001)
            return
        try:
            if kind == "terminal":
                require(self.get_query_argument("target", "") == "local")
                target = self.get_query_argument("id", "")
                await session_by_id(target)
                mux = TMUX
            else:
                role = self.get_query_argument("role", "")
                async with LOCK:
                    require((await aris_state())["running"])
                    await aris_session(role)
                mux, target = ARIS, "=" + role
        except web.HTTPError:
            self.close(4000)
            return
        if not self.ws_connection or not authorized(self.token):
            self.close(4001)
            return
        self.loop = asyncio.get_running_loop()
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.buffer = bytearray()
        master, slave = pty.openpty()
        self.fd = master
        try:
            self.resize(120, 36)
            self.proc = subprocess.Popen(
                [*mux, "attach-session", "-t", target],
                stdin=slave,
                stdout=slave,
                stderr=slave,
                env=ENV,
                cwd=ROOT,
                start_new_session=True,
            )
        finally:
            os.close(slave)
        os.set_blocking(master, False)
        CLIENTS.add(self)
        self.loop.add_reader(master, self.output)

    def resize(self, cols, rows):
        size = struct.pack("HHHH", min(250, max(2, rows)), min(500, max(2, cols)), 0, 0)
        fcntl.ioctl(self.fd, termios.TIOCSWINSZ, size)

    def output(self):
        try:
            chunk = os.read(self.fd, 32768)
            if not chunk:
                self.close(1000)
                return
            data = self.decoder.decode(chunk)
            if data:
                self.loop.remove_reader(self.fd)
                future = self.write_message(dict(type="output", data=data))
                future.add_done_callback(self.resume)
        except BlockingIOError:
            pass
        except (OSError, WebSocketClosedError):
            self.close(1000)

    def resume(self, future):
        if future.cancelled() or future.exception():
            self.close(1000)
        elif self.fd is not None:
            self.loop.add_reader(self.fd, self.output)

    def flush_input(self):
        try:
            del self.buffer[: os.write(self.fd, self.buffer)]
        except BlockingIOError:
            pass
        except OSError:
            self.close(1000)
            return
        if self.buffer:
            self.loop.add_writer(self.fd, self.flush_input)
        else:
            self.loop.remove_writer(self.fd)

    def on_message(self, message):
        if not authorized(self.token) or self.fd is None:
            self.close(4001)
            return
        try:
            msg = json.loads(message)
            if msg["type"] == "input":
                self.buffer.extend(msg["data"].encode())
                if len(self.buffer) > 1048576:
                    self.close(1009)
                    return
                self.flush_input()
            elif msg["type"] == "resize":
                self.resize(int(msg["cols"]), int(msg["rows"]))
        except (KeyError, AttributeError, TypeError, ValueError, OSError, OverflowError):
            self.close(1008)

    def on_close(self):
        CLIENTS.discard(self)
        if self.fd is not None:
            self.loop.remove_reader(self.fd)
            self.loop.remove_writer(self.fd)
            os.close(self.fd)
            self.fd = None
        if self.proc:
            asyncio.create_task(reap(self.proc))


async def reap(proc):
    for _ in range(20):
        if proc.poll() is not None:
            return
        await asyncio.sleep(0.05)
    proc.terminate()
    proc.wait(timeout=2)


def running():
    try:
        current = json.loads(PID.read_text())
        proc = Path("/proc") / str(current["pid"])
        argv = (proc / "cmdline").read_bytes().split(b"\0")
        if proc.stat().st_uid == os.getuid() and argv[-3:] == [
            os.fsencode(WEB / "server.py"),
            b"serve",
            b"",
        ]:
            return current
    except (OSError, ValueError, KeyError):
        pass
    return None


async def serve():
    with (STATE / "server.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not PASSWD.exists():
            sys.exit("请先运行 ./web init")
        static = r"/(|superaris|aris|app\.js|style\.css|aris\.js|aris\.css|vendor/(?:xterm\.js|addon-fit\.js|xterm\.css))"
        app = web.Application(
            [(static, Static), (r"/api/(.+)", Api), (r"/(terminal|aris-terminal)", Terminal)],
            websocket_max_message_size=512 * 1024,
            websocket_ping_interval=25,
            websocket_ping_timeout=20,
            log_function=lambda handler: None,
        )
        server = app.listen(PORT, address="127.0.0.1", max_body_size=16384, xheaders=False)
        stop = asyncio.Event()
        loop = asyncio.get_running_loop()
        for sig in (signal.SIGTERM, signal.SIGINT):
            loop.add_signal_handler(sig, stop.set)
        save(PID, dict(pid=os.getpid(), url=ORIGIN or f"http://127.0.0.1:{PORT}/"))
        try:
            while not stop.is_set():
                try:
                    await asyncio.wait_for(stop.wait(), 30)
                except asyncio.TimeoutError:
                    expire()
        finally:
            server.stop()
            for client in list(CLIENTS):
                client.close(1000)
            await asyncio.sleep(0.15)
            PID.unlink(missing_ok=True)


def main():
    action = sys.argv[1] if len(sys.argv) > 1 else "start"
    if action == "serve":
        asyncio.run(serve())
        return
    current = running()
    if action == "status":
        print(f"运行中  PID {current['pid']}  {current['url']}" if current else "未运行")
        print("状态目录", STATE)
        return
    if action == "stop":
        if current:
            os.kill(current["pid"], signal.SIGTERM)
            for _ in range(60):
                if not running():
                    break
                time.sleep(0.1)
            if running():
                sys.exit("Web 进程仍在退出，请稍后检查。")
        print("Web 已停止，tmux 会话保留。")
        return
    if action not in ("init", "start", "reset"):
        sys.exit("用法  ./web [start|status|stop|init|reset|serve]")
    if current:
        if action == "reset":
            sys.exit("请先用 ./web stop 停止服务。")
        print("服务正在运行", current["url"])
        return
    if not ROOT.is_dir() or not ROOT.is_absolute():
        sys.exit("WB_ROOT 需要指向可用目录")
    subprocess.run([*TMUX, "-V"], env=ENV, check=True)
    if not PASSWD.exists() or action == "reset":
        with (STATE / "setup.lock").open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            if not PASSWD.exists() or action == "reset":
                reset()
    if action == "start":
        with LOG.open("ab") as output:
            proc = subprocess.Popen(
                [sys.executable, "-I", "-B", str(WEB / "server.py"), "serve"],
                cwd=BASE,
                stdin=subprocess.DEVNULL,
                stdout=output,
                stderr=output,
                start_new_session=True,
            )
        for _ in range(80):
            current = running()
            if current:
                print("服务已启动", current["url"])
                print("日志", LOG)
                return
            if proc.poll() is not None:
                break
            time.sleep(0.1)
        sys.exit(f"启动未完成，请检查端口和日志 {LOG}")


if __name__ == "__main__":
    main()
