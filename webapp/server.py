"""Web gateway and isolated tmux workspace worker."""

import asyncio
import base64
import codecs
from contextlib import ExitStack, asynccontextmanager, contextmanager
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
import stat
import struct
import subprocess
import sys
import termios
import time

WEB = Path(__file__).resolve().parent
BASE = WEB.parent
sys.path.insert(0, str(WEB))
sys.path.insert(0, str(WEB / "vendor"))
from accounts import Accounts
from workspaces import Workspaces, WorkspaceError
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
ARIS_META = STATE / "aris.json"
SHELL_ROLES = ("main", "engineer", "writer")
LOG = STATE / "web.log"
COOKIE = "wb_" + KEY
DB = None
SPACES = None
ACCOUNT_LOCK = asyncio.Lock()
HASH_LIMIT = asyncio.Semaphore(2)
DUMMY = dict(salt=secrets.token_hex(24), digest="0" * 64)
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
if os.getenv("WB_WORKER") == "1":
    ENV.update(CUDA_HOME="/usr/local/cuda-12.4", LD_LIBRARY_PATH="/usr/local/cuda-12.4/lib64")
if not (Path(ENV.get("XDG_CONFIG_HOME") or HOME / ".config") / "herdr/config.toml").exists():
    ENV.setdefault("HERDR_CONFIG_PATH", str(BASE / "config/herdr.toml"))
PORT = int(os.getenv("WB_PORT", "47474"))
if not 1 <= PORT <= 65535:
    sys.exit("WB_PORT 需要在 1 到 65535 之间")
ORIGIN = os.getenv("WB_ORIGIN", "").rstrip("/")
DEVICE_COOKIE = ("__Secure-" if ORIGIN else "") + COOKIE + "_device"
if ORIGIN and not re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]+)?", ORIGIN):
    sys.exit("WB_ORIGIN 须为 https://域名 或 https://域名:端口")
LOGINS = {}
CLIENTS = set()
ATTEMPTS = {}
REGISTRATIONS = []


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
    fmt = "#{session_id}\t#{pid}\t#{session_created}\t#{session_windows}\t#{session_attached}\t#{session_name}\t#{pane_current_path}"
    out = await command(*TMUX, "list-sessions", "-F", fmt, check=False)
    rows = []
    for line in (out or "").splitlines():
        parts = line.split("\t", 6)
        if len(parts) == 7 and re.fullmatch(r"\$[0-9]+", parts[0]) and all(n.isdecimal() for n in parts[1:5]):
            sid, pid, created, windows, attached, name, cwd = parts
            rows.append(
                dict(
                    id=sid,
                    key=f"{pid}:{sid}:{created}",
                    name=name,
                    cwd=cwd,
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


def directory_path(raw, *, browse=False):
    require(isinstance(raw, str) and (browse or raw), "请选择项目目录")
    path = Path(raw)
    if browse and not path.is_absolute():
        path = ROOT / path
    require(path.is_relative_to(ROOT) and not any(
        p.startswith(".") or not p.isprintable() for p in path.relative_to(ROOT).parts
    ), "只能选择当前工作区内的非隐藏目录")
    require(browse or path != ROOT, "请选择或新建独立的项目子目录")
    return path


@contextmanager
def open_directory(path):
    """Walk without following symlinks, including during mkdir and preview."""
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    try:
        fd = os.open(ROOT, flags)
        try:
            for part in path.relative_to(ROOT).parts:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            yield fd
        finally:
            os.close(fd)
    except FileExistsError as exc:
        raise web.HTTPError(409, reason="同名文件或目录已存在") from exc
    except FileNotFoundError as exc:
        raise web.HTTPError(404, reason="目录或文件已不存在") from exc
    except OSError as exc:
        raise web.HTTPError(400, reason="无法访问该路径，请检查权限并避开符号链接") from exc


def directories(raw):
    path = directory_path(raw, browse=True)
    with open_directory(path) as fd, os.scandir(fd) as items:
        names = []
        for entry in items:
            name = entry.name
            if not name.startswith(".") and name.isprintable() and entry.is_dir(follow_symlinks=False):
                names.append(name)
                if len(names) > 500:
                    break
    return dict(root=str(ROOT), path=str(path), parent=str(path.parent) if path != ROOT else None,
                directories=[dict(name=n, path=str(path / n)) for n in sorted(names[:500], key=str.casefold)],
                truncated=len(names) > 500)


def create_directory(body):
    parent = body.get("parent")
    require(isinstance(parent, str) and Path(parent).is_absolute(), "请选择上级目录")
    path = directory_path(parent, browse=True)
    name = body.get("name")
    require(isinstance(name, str) and name and name == name.strip() and name.isprintable()
            and not name.startswith(".") and "/" not in name and "\\" not in name
            and len(name.encode()) <= 255, "请输入非隐藏的单级目录名，不含斜杠或首尾空格")
    with open_directory(path) as fd:
        os.mkdir(name, 0o700, dir_fd=fd)
    return directories(str(path / name))


def existing_project(raw):
    try:
        path = directory_path(raw)
        with open_directory(path):
            return path
    except web.HTTPError:
        return None


def project():
    try:
        return existing_project(BOUND.read_text())
    except (OSError, UnicodeError):
        return None


def binding(path, *, check=False):
    if not path:
        return {}
    try:
        meta = path / ".aris/workbench/launch.json"
        if meta.resolve() == meta and not meta.is_symlink():
            if not meta.exists():
                return {}
            if meta.is_file():
                info = json.loads(meta.read_text())
                if (isinstance(info, dict) and info.get("session") == GROUP
                        and info.get("project", str(path)) == str(path)
                        and info.get("host", "herdr") == "herdr"
                        and isinstance(info.get("roles", {}), dict)):
                    return info
    except (OSError, RuntimeError, ValueError):
        pass
    require(not check, "此项目的工作台记录无效或已绑定到其他会话，请先核对原项目", 409)
    return {}


@asynccontextmanager
async def aris_lock():
    # Each workspace RPC runs in a new process. Never block the gateway event loop.
    with (STATE / "aris.lock").open("a") as lock:
        deadline = time.monotonic() + 12
        while True:
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except BlockingIOError:
                require(time.monotonic() < deadline, "工作台正在切换，请稍后重试", 409)
                await asyncio.sleep(0.03)
        yield


async def aris_running():
    return bool(await command(*ARIS, "list-sessions", "-F", "#{session_name}", check=False))


async def aris_state():
    running = await aris_running()
    path = project()
    try:
        meta = json.loads(ARIS_META.read_text())
    except (OSError, ValueError):
        meta = {}
    if not isinstance(meta, dict):
        meta = {}
    recent = [str(path)] if path else []
    history = meta.get("recent")
    if isinstance(history, list):
        for item in history[:10]:
            if item not in recent and existing_project(item):
                recent.append(item)
    mode = ("shell" if meta.get("mode") == "shell" else "wizard") if running else None
    active = path if running else None
    info = binding(active)
    roles = {k: dict(harness=v.get("harness")) for k, v in info.get("roles", {}).items()
             if k in SHELL_ROLES and isinstance(v, dict)}
    return dict(
        enabled=True, native=mode != "shell", running=running, mode=mode, bound=bool(active),
        configured=bool(info), roles=roles, recent=recent[:10],
        workspace=dict(account=ACCOUNT, host=HOST, root=str(ROOT), path=str(active or ROOT)),
    )


async def aris_session(role, path):
    require(role in (*SHELL_ROLES, "superaris"))
    if await command(*ARIS, "has-session", "-t", "=" + role, check=False) is not None:
        return
    args = [
        *ARIS,
        "new-session",
        "-d",
        "-s",
        role,
        "-c",
        str(path or ROOT).replace("#", "##"),
        "-x",
        "140",
        "-y",
        "42",
    ]
    if role == "superaris":
        args += [sys.executable, "-B", str(BASE / "integration/host-wizard.py")]
        if path:
            args.append("--selected")
    await command(*args, env=dict(ENV, PYTHONPATH=str(TOOLS / "python")))


async def attach_aris(role):
    async with aris_lock():
        state = await aris_state()
        require(state["running"], "请先打开项目", 409)
        require(role != "superaris" or state["native"], "当前工作台处于终端模式", 409)
        require(state["bound"] or role == "superaris", "请先选择项目", 409)
        path = Path(state["workspace"]["path"]) if state["bound"] else None
        await aris_session(role, path)


@contextmanager
def workbench_record(path, recent, *, deleting):
    """Keep the project and metadata directories pinned until a confirmed rename."""
    with open_directory(path) as root, ExitStack() as stack:
        def pin(name, parent, flags):
            fd = os.open(name, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600, dir_fd=parent)
            stack.callback(os.close, fd)
            return fd

        # Projects opened in shell mode need only removal from recent history.
        try:
            aris = pin(".aris", root, os.O_DIRECTORY)
            folder = pin("workbench", aris, os.O_DIRECTORY)
            launch = pin("launch.json", folder, os.O_RDONLY)
        except FileNotFoundError:
            require(str(path) in recent, "这个目录没有可删除的工作台", 404)
            yield dict(path=str(path), configured=False, revision="recent"), None
            return

        if deleting:
            lock = pin("launch.lock", folder, os.O_RDWR | os.O_CREAT)
            require(stat.S_ISREG(os.fstat(lock).st_mode), "无效的工作台锁", 409)
            try:
                fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except BlockingIOError:
                raise web.HTTPError(409, reason="项目正在启动，请稍后再试")
        meta = os.fstat(launch)
        require(stat.S_ISREG(meta.st_mode) and meta.st_size <= 16 * 1024 * 1024,
                "工作台记录无法识别，已取消删除", 409)
        with os.fdopen(launch, "rb", closefd=False) as stream:
            raw = stream.read(16 * 1024 * 1024 + 1)
        try:
            info = json.loads(raw)
        except ValueError:
            raise web.HTTPError(409, reason="工作台记录损坏，已取消删除")
        require(isinstance(info, dict) and info.get("session") == GROUP
                and info.get("project") == str(path) and info.get("host", "herdr") == "herdr"
                and isinstance(info.get("roles", {}), dict),
                "无法确认工作台归属，已取消删除", 409)
        identity = f"{meta.st_dev}:{meta.st_ino}:{meta.st_mtime_ns}".encode()
        revision = hashlib.sha256(identity + raw).hexdigest()
        yield dict(path=str(path), configured=True, revision=revision), (aris, folder, meta, info)


def manage_workbench(path, state, confirmation):
    from aris_layout import detach_layout

    recent = state["recent"]
    with workbench_record(path, recent, deleting=confirmation is not None) as (details, record):
        if confirmation is None:
            return details
        require(confirmation == details["revision"], "记录已变化，请重新确认删除", 409)
        remaining = [item for item in recent if item != str(path)]

        def forget():
            if project() == path:
                BOUND.unlink(missing_ok=True)
            save(ARIS_META, dict(mode=None, recent=remaining))

        if record is None:
            forget()
            return details
        aris, folder, meta, info = record
        backup = "workbench-deleted-" + time.strftime("%Y%m%d-%H%M%S-") + secrets.token_hex(5)
        try:
            with detach_layout(GROUP, path, info):
                require(os.path.samestat(os.fstat(folder), os.stat("workbench", dir_fd=aris, follow_symlinks=False))
                        and os.path.samestat(meta, os.stat("launch.json", dir_fd=folder, follow_symlinks=False)),
                        "工作台已变化，请重新确认", 409)
                os.rename("workbench", backup, src_dir_fd=aris, dst_dir_fd=aris)
                try:
                    forget()
                except Exception:
                    os.rename(backup, "workbench", src_dir_fd=aris, dst_dir_fd=aris)
                    raise
        except ValueError as exc:
            raise web.HTTPError(409, reason=str(exc)) from exc
        details["backup"] = str(path / ".aris" / backup)
        return details


async def aris_action(action, body):
    async with aris_lock():
        state = await aris_state()
        recent = state["recent"]
        if action == "start":
            mode = body.get("mode", "wizard")
            require(mode in ("shell", "wizard"), "请选择有效的启动方式")
            path = directory_path(body.get("path")) if body else None
            if path:
                with open_directory(path):
                    if mode == "wizard":
                        binding(path, check=True)
            if state["running"]:
                require(mode == state["mode"] and (not path or str(path) == state["workspace"]["path"]),
                        "请先停止当前工作台，再切换项目或模式", 409)
                return state
            if path:
                BOUND.write_text(str(path))
                recent = [str(path)] + [p for p in recent if p != str(path)]
            else:
                BOUND.unlink(missing_ok=True)
            save(ARIS_META, dict(mode=mode, recent=recent[:10]))
            try:
                for role in SHELL_ROLES if mode == "shell" else ("superaris",):
                    await aris_session(role, path)
            except BaseException:
                await command(*ARIS, "kill-server", check=False)
                BOUND.unlink(missing_ok=True)
                raise
        elif action == "stop":
            if state["running"]:
                await command(*ARIS, "kill-server", check=False)
            if state["mode"] == "wizard":
                path = project()
                if binding(path):
                    await command(
                        str(TOOLS / "bin/superaris"), "receiver", str(path), "--action", "stop", check=False
                    )
                await command(str(TOOLS / "bin/herdr"), "--session", GROUP, "server", "stop", check=False)
            save(ARIS_META, dict(mode=None, recent=recent))
            BOUND.unlink(missing_ok=True)
        else:
            raise web.HTTPError(404)
        return await aris_state()


PREVIEW_TYPES = {".txt", ".md", ".json", ".csv", ".tex", ".log", ".py", ".html",
                 ".yaml", ".yml", ".tsv", ".rst"}


# Read inside the same workspace process as the terminal. Keep each response,
# including base64 and JSON, below the worker's 2 MiB RPC limit.
DOCUMENT_TYPES = PREVIEW_TYPES | {".markdown", ".htm", ".pdf", ".png", ".jpg", ".jpeg",
                                  ".gif", ".webp", ".docx", ".pptx", ".xlsx"}
DOCUMENT_CHUNK = 1024 * 1024
DOCUMENT_LIMIT = 32 * DOCUMENT_CHUNK


# The separate upload worker must use the same exclusions as the gateway.
PRIVATE_AREAS = [STATE, BASE]
if os.getenv("WB_MULTIUSER") == "1":
    runtime_path = Path(os.environ["WB_WORKER_ROOT"]).resolve()
    PRIVATE_AREAS.extend((Path(os.getenv("WB_WORKSPACE_ROOT", STATE / "workspaces")).resolve(), runtime_path))
    if runtime_path.parent.name == "access":
        PRIVATE_AREAS.append(runtime_path.parent)


def private_document_path(path):
    return any(path.is_relative_to(area) for area in PRIVATE_AREAS)


def document_folder(path, base):
    entries = []
    with open_directory(path) as fd, os.scandir(fd) as items:
        for entry in items:
            name = entry.name
            if name.startswith(".") or not name.isprintable() or private_document_path(path / name):
                continue
            try:
                info = entry.stat(follow_symlinks=False)
            except OSError:
                continue
            folder = stat.S_ISDIR(info.st_mode)
            if not folder and not stat.S_ISREG(info.st_mode):
                continue
            previewable = Path(name).suffix.lower() in DOCUMENT_TYPES and info.st_size <= DOCUMENT_LIMIT
            entries.append(dict(name=name, folder=folder, size=info.st_size, modified=int(info.st_mtime),
                                previewable=previewable))
            if len(entries) > 500:
                break
    entries.sort(key=lambda e: (e["folder"], -e["modified"], e["name"].casefold()))
    return dict(path=str(path), parent=str(path.parent) if path != base else None,
                entries=entries[:500], truncated=len(entries) > 500)


def check_document_path(base, path):
    require(base.is_absolute() and base.is_relative_to(ROOT) and path.is_relative_to(base)
            and not any(p.startswith(".") or not p.isprintable() for p in path.relative_to(ROOT).parts)
            and not private_document_path(path), "只能打开当前工作目录及其子目录中的非隐藏文件")


def document(base, body):
    raw, offset = body.get("path", ""), body.get("offset", 0)
    require(isinstance(raw, str) and len(raw) <= 4096 and raw.isprintable(), "文件路径无效")
    require(type(offset) is int and 0 <= offset < DOCUMENT_LIMIT, "读取位置无效")
    path = HOME / raw[2:] if raw.startswith("~/") else base / raw
    check_document_path(base, path)
    if path == base:
        return document_folder(path, base)
    with open_directory(path.parent) as parent:
        info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
        if stat.S_ISDIR(info.st_mode):
            return document_folder(path, base)
        require(stat.S_ISREG(info.st_mode) and path.suffix.lower() in DOCUMENT_TYPES,
                "只支持普通文档，不支持符号链接或此文件格式")
        fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            info = os.fstat(fd)
            require(stat.S_ISREG(info.st_mode), "文件已变化，请刷新", 409)
            require(info.st_size <= DOCUMENT_LIMIT, "文件超过 32 MiB，暂不支持在网页中打开")
            revision = f"{info.st_dev}-{info.st_ino}-{info.st_mtime_ns}-{info.st_size}"
            require(not offset or (offset < info.st_size and body.get("revision") == revision),
                    "文件已更新，请重新打开", 409)
            stream.seek(offset)
            data = stream.read(min(DOCUMENT_CHUNK, info.st_size - offset))
            require(len(data) == min(DOCUMENT_CHUNK, info.st_size - offset)
                    and os.fstat(fd).st_mtime_ns == info.st_mtime_ns, "文件已更新，请重新打开", 409)
    return dict(path=str(path), parent=str(path.parent), size=info.st_size,
                revision=revision, data=base64.b64encode(data).decode("ascii"))


async def document_base(body):
    session = body.get("session")
    if session == "aris":
        async with aris_lock():
            base = project() if await aris_running() else None
        require(base, "请先打开研究项目", 409)
    else:
        require(isinstance(session, str) and re.fullmatch(r"\$[0-9]{1,12}", session), "请先打开会话")
        current = await session_by_id(session)
        base = Path(current["cwd"])
    return base


async def read_document(body):
    return await asyncio.to_thread(document, await document_base(body), body)


def files(path):
    if not path or path in (HOME, BASE, Path("/")) or private_document_path(path):
        return {}
    result = {}
    with open_directory(path) as root_fd:
        walk = os.fwalk(".", dir_fd=root_fd, follow_symlinks=False)
        for index, (current, dirs, names, fd) in enumerate(walk):
            if index >= 150:
                break
            parent = Path(current)
            dirs[:] = sorted(
                d for d in dirs if not d.startswith(".") and d.isprintable()
                and not private_document_path(path / parent / d)
                and d not in ("node_modules", "__pycache__", "venv") and len(parent.parts) < 4
            )[:24]
            for name in sorted(names):
                item = parent / name
                if name.startswith(".") or not name.isprintable() or item.suffix.lower() not in DOCUMENT_TYPES:
                    continue
                try:
                    if stat.S_ISREG(os.stat(name, dir_fd=fd, follow_symlinks=False).st_mode):
                        result[str(item)] = path / item
                except OSError:
                    continue  # The file may have changed since fwalk.
                if len(result) >= 250:
                    return result
    return result


def preview(path, name):
    item = files(path).get(name)
    require(item and item.suffix.lower() in PREVIEW_TYPES, "文件已变化", 404)
    with open_directory(item.parent) as parent:
        fd = os.open(item.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
        with os.fdopen(fd, "rb") as stream:
            require(stat.S_ISREG(os.fstat(fd).st_mode), "文件已变化", 404)
            raw = stream.read(65537)
    return dict(text=raw[:65536].decode(errors="replace"), truncated=len(raw) > 65536,
                absolutePath=str(item))


class Base(web.RequestHandler):
    def set_default_headers(self):
        self.set_header("Cache-Control", "no-store")
        self.set_header("Referrer-Policy", "no-referrer")
        self.set_header("X-Content-Type-Options", "nosniff")
        self.set_header(
            "Content-Security-Policy",
            "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; frame-src blob: 'self'; font-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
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
        self.set_header(
            "Content-Type",
            {".html": "text/html", ".js": "text/javascript", ".css": "text/css"}[path.suffix]
            + "; charset=utf-8",
        )
        self.finish(content)


def require_runtime():
    require(SPACES is not None, "当前未启用多用户工作区", 503)


def revoke_user(uid):
    DB.forget_user_devices(uid)
    for token, entry in list(LOGINS.items()):
        if entry[2] == uid:
            revoke(token)


async def credential(password, current=None):
    require(isinstance(password, str) and len(password) <= 512
            and not re.search(r"[\ud800-\udfff]", password), "密码格式无效")
    if current is None:
        require(12 <= len(password) <= 128, "密码长度须为 12 至 128 位")
    salt = current["salt"] if current else secrets.token_hex(24)
    async with HASH_LIMIT:
        digest = await asyncio.to_thread(hash_password, password, salt)
    return dict(salt=salt, digest=digest)


async def verify(password, stored):
    actual = await credential(password, stored or DUMMY)
    return bool(stored) and hmac.compare_digest(actual["digest"], stored["digest"])


async def manage_user(method, route, body, token):
    require(LOGINS[token][2] == 1, "仅管理员可管理用户", 403)
    if method == "GET" and route == "users":
        online = {entry[2] for entry in LOGINS.values()}
        return dict(users=[dict(u, online=u["id"] in online) for u in DB.list_users()])
    require_runtime()
    match = re.fullmatch(r"users/([1-9]\d{0,17})(?:/(logout|password))?", route)
    require(match, "操作不存在", 404)
    uid, task = int(match[1]), match[2]
    require(uid != 1, "不能在这里修改管理员", 403)
    async with ACCOUNT_LOCK:
        require(authorized(token), "请重新登录", 401)
        user = DB.get(uid)
        require(user, "账号不存在", 404)
        if method == "PATCH" and not task:
            status = body.get("status")
            valid = {"pending": ("active", "rejected"), "active": ("disabled",),
                     "disabled": ("active",), "rejected": ()}
            require(status in valid[user["status"]], "状态已变化，请刷新用户列表", 409)
            if status == "active":
                # Fail closed: a failed provision must not grant terminal access.
                await SPACES.ensure(user)
            if status == "disabled":
                revoke_user(uid)
                await SPACES.stop(uid)
            return dict(user=DB.set_status(uid, status))
        if method == "POST" and task in ("logout", "password"):
            require(user["status"] == "active", "仅支持已启用的账号", 409)
            if task == "password":
                DB.set_password(uid, await credential(body.get("password")))
                ATTEMPTS.pop(uid, None)
            revoke_user(uid)
            return {}
        if method == "DELETE" and not task:
            require(user["status"] in ("disabled", "rejected"), "请先禁用账号", 409)
            revoke_user(uid)
            if user["status"] == "disabled":
                await SPACES.stop(uid, remove=True)
            DB.delete(uid)
            return {}
    raise web.HTTPError(405)


def throttle(bucket, limit):
    now = time.monotonic()
    bucket[:] = [t for t in bucket if now - t < 60]
    require(len(bucket) < limit, "尝试过多，请稍后再试", 429)
    bucket.append(now)


class Api(Base):
    def forget_device(self):
        device = self.get_cookie(DEVICE_COOKIE, "")
        if device:
            DB.forget_device(device)
            self.set_cookie(DEVICE_COOKIE, "", httponly=True, samesite="Strict",
                            secure=bool(ORIGIN), path="/api/", max_age=0, expires_days=-1)

    async def handle(self, route):
        try:
            await self.dispatch(route)
        except ValueError as exc:
            raise web.HTTPError(400, reason=str(exc)) from exc
        except WorkspaceError as exc:
            raise web.HTTPError(503, reason=str(exc)) from exc

    async def dispatch(self, route):
        method = self.request.method
        token = self.get_cookie(COOKIE, "")
        try:
            body = json.loads(self.request.body or b"{}")
        except (ValueError, UnicodeError):
            raise web.HTTPError(400, reason="无效的请求")
        require(isinstance(body, dict))
        device_token = self.get_cookie(DEVICE_COOKIE, "")
        if route == "device" and method == "GET":
            return self.finish(dict(device=DB.trusted_device(device_token)))
        if route == "device" and method == "DELETE":
            require(self.request.headers.get("Origin") and
                    self.request.headers.get("Content-Type", "").split(";")[0].strip() == "application/json",
                    "请从登录页操作", 403)
            async with ACCOUNT_LOCK:
                self.forget_device()
            return self.finish(dict(device=None))
        if route in ("register", "login") and method == "POST":
            require(self.request.headers.get("Content-Type", "").split(";")[0].strip() == "application/json")
            username = body.get("username")
            password = body.get("password")
            if route == "register":
                require_runtime()
                throttle(REGISTRATIONS, 12)
                require(len(DB.list_users()) < 1000, "申请数量已达上限，请联系管理员", 429)
                DB.register(username, body.get("note", ""), await credential(password))
                return self.finish(dict(message="申请已提交，管理员批准后即可登录。"))
            user = DB.find(username)
            uid = user["id"] if user else 0
            via_device = body.get("useDevice") is True
            remember = body.get("remember") is True
            stored = DB.credential(uid) if uid else None
            if via_device or remember:
                require(self.request.headers.get("Origin"), "请从登录页操作", 403)
            if via_device:
                require("password" not in body and not remember, "请选择一种登录方式")
            else:
                attempts = ATTEMPTS.setdefault(uid, [])
                throttle(attempts, 8)
                require(await verify(password, stored), "用户名或密码错误", 401)
                attempts.clear()
            async with ACCOUNT_LOCK:
                if via_device:
                    device = DB.trusted_device(device_token)
                    require(device and user and device["username"] == user["username"],
                            "设备信任已失效，请输入密码登录", 401)
                user = DB.get(uid)
                require(user and stored == DB.credential(uid), "登录信息已变化，请重试", 401)
                reason = {"pending": "申请正在等待管理员审核", "disabled": "账号已禁用，请联系管理员",
                          "rejected": "注册申请未通过，请联系管理员"}
                require(user["status"] == "active", reason.get(user["status"], "账号未启用"), 403)
                if uid != 1:
                    require_runtime()
                    await SPACES.ensure(user)
                user = DB.touch_login(uid)
                if via_device or remember:
                    fresh, expires = DB.remember_device(uid, device_token, renew=not via_device)
                    self.set_cookie(DEVICE_COOKIE, fresh, httponly=True, samesite="Strict",
                                    secure=bool(ORIGIN), path="/api/", expires=expires,
                                    max_age=max(0, expires - int(time.time())))
                else:
                    self.forget_device()
                revoke(token)
                token, csrf = secrets.token_urlsafe(32), secrets.token_urlsafe(32)
                LOGINS[token] = (csrf, time.monotonic() + 12 * 3600, uid)
            self.set_cookie(COOKIE, token, httponly=True, samesite="Strict", secure=bool(ORIGIN), path="/")
            return self.finish(dict(user=user, csrf=csrf, trusted=via_device or remember))
        require(authorized(token), "请登录", 401)
        uid = LOGINS[token][2]
        if method != "GET":
            require(authorized(token, self.request.headers.get("X-CSRF-Token", "")),
                    "登录状态已变化，请刷新", 403)
        if (method, route) == ("GET", "me"):
            user = DB.get(uid)
            device = DB.trusted_device(device_token)
            response = dict(user=user, csrf=LOGINS[token][0], trusted=bool(device and device["username"] == user["username"]))
        elif (method, route) == ("POST", "logout"):
            if body.get("forget") is not False:
                self.forget_device()
            revoke(token)
            self.clear_cookie(COOKIE)
            response = {}
        elif (method, route) == ("POST", "password"):
            async with ACCOUNT_LOCK:
                require(authorized(token), "请重新登录", 401)
                require(await verify(body.get("current"), DB.credential(uid)), "当前密码错误")
                pending = await credential(body.get("password"))
                require(authorized(token), "请重新登录", 401)
                DB.set_password(uid, pending)
                revoke_user(uid)
                self.forget_device()
            self.clear_cookie(COOKIE)
            response = {}
        elif route == "users" or route.startswith("users/"):
            response = await manage_user(method, route, body, token)
        elif (method, route) == ("GET", "resources"):
            import monitor
            accounts = DB.list_users()
            response = await monitor.snapshot(uid, accounts, SPACES, ROOT, TMUX, ARIS, ENV)
            require(authorized(token), "请重新登录", 401)
        elif (method, route) == ("GET", "targets"):
            response = dict(targets=[TARGET if uid == 1 else dict(id="local", label="phl@workspace · " + DB.get(uid)["username"])])
        else:
            params = {k: self.get_query_argument(k, "") for k in ("path", "target", "project")
                      if k in self.request.query_arguments}
            if uid == 1:
                response = await workspace_action(method, route, params, body)
            else:
                require_runtime()
                reply = await SPACES.request(uid, dict(method=method, route=route, params=params, body=body))
                require(authorized(token), "请重新登录", 401)
                if "error" in reply:
                    status = reply.get("status")
                    raise web.HTTPError(status if status in (400, 403, 404, 405, 409, 413, 504) else 400,
                                        reason=str(reply["error"])[:240])
                response = reply.get("result")
                require(isinstance(response, dict), "工作区返回格式无效", 502)
        self.finish(response)

    get = post = patch = delete = handle


async def workspace_action(method, route, params, body):
    if route == "sessions" or route.startswith("sessions/"):
        require(params.get("target", "") == "local")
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
    elif route == "files" and method == "POST":
        import file_ops
        response = await asyncio.to_thread(file_ops.action, await document_base(body), body,
                                           open_directory, check_document_path)
    elif route == "lab" and method == "POST":
        import research_lab
        response = await asyncio.to_thread(research_lab.action, await document_base({"session": "aris"}), body,
                                           open_directory, check_document_path)
    elif route == "history" and method == "POST":
        sid = body.get("session")
        if sid == "aris":
            role = body.get("role")
            require(role in (*SHELL_ROLES, "superaris"), "请选择终端")
            mux, pane = ARIS, "=" + role + ":"
        else:
            require(isinstance(sid, str) and re.fullmatch(r"\$[0-9]{1,12}", sid), "请选择会话")
            await session_by_id(sid)
            mux, pane = TMUX, sid + ":"
        raw = await command(*mux, "capture-pane", "-p", "-J", "-S", "-10000", "-t", pane, check=False)
        require(raw is not None, "当前终端无法读取历史", 409)
        # Keep both the gateway reply and the JSON-escaped worker RPC bounded.
        cut = len(raw) > 270000 or raw.count("\n") >= 10000
        response = dict(text=raw[-270000:], truncated=cut)
    elif route == "documents" and method == "POST":
        response = await read_document(body)
    elif route == "aris" and method == "GET":
        async with aris_lock():
            response = await aris_state()
    elif route == "aris/workbench" and method in ("GET", "DELETE"):
        path = directory_path(params.get("path"))
        revision = None
        if method == "DELETE":
            revision = body.get("revision")
            require(isinstance(revision, str) and revision, "请先确认要删除的工作台")
        async with aris_lock():
            state = await aris_state()
            require(not state["running"], "请先停止当前工作台，再管理已保存的项目", 409)
            response = await asyncio.to_thread(manage_workbench, path, state, revision)
            if method == "DELETE":
                response["state"] = await aris_state()
    elif route == "aris/directories" and method == "GET":
        response = directories(params.get("path", ""))
    elif route == "aris/directory" and method == "POST":
        response = create_directory(body)
    elif route.startswith("aris/") and method == "POST":
        response = await aris_action(route[5:], body)
    elif route.startswith("aris/") and method == "GET":
        async with aris_lock():
            path = project() if await aris_running() else None
        if route == "aris/projects":
            response = dict(projects=["."])
        elif route == "aris/files":
            response = dict(files=list(await asyncio.to_thread(files, path)))
        elif route == "aris/file":
            response = await asyncio.to_thread(preview, path, params.get("path", ""))
        elif route in ("aris/board", "aris/usage"):
            require(params.get("project", ".") == ".")
            require(binding(path), "请先在 SuperARIS 向导中启动项目", 409)
            args = ["board"] if route == "aris/board" else ["usage", "--by-role", "--hours", "24"]
            out = await command(str(TOOLS / "bin/superaris"), *args, str(path), "--json", timeout=30)
            response = json.loads(out)
        else:
            raise web.HTTPError(404)
    else:
        raise web.HTTPError(404)
    return response


async def rpc():
    """Run a single API operation entirely inside the user's mount namespace."""
    try:
        args = json.load(sys.stdin)
        print(json.dumps(dict(result=await workspace_action(**args)), ensure_ascii=False))
    except web.HTTPError as exc:
        print(json.dumps(dict(error=exc.reason or "操作失败", status=exc.status_code)))


async def attach(kind, target, cols=120, rows=36):
    """Worker side. The private stdin pipe carries only resize/input events."""
    if kind == "terminal":
        await session_by_id(target)
        mux = TMUX
    else:
        await attach_aris(target)
        mux, target = ARIS, "=" + target
    master, slave = pty.openpty()
    try:
        resize_fd(slave, cols, rows)
        proc = subprocess.Popen([*mux, "attach-session", "-t", target],
                                stdin=slave, stdout=slave, stderr=slave,
                                env=ENV, cwd=ROOT, start_new_session=True)
    finally:
        os.close(slave)
    # A separate process per attached terminal keeps backpressure local.
    import selectors
    pending, queued = bytearray(), bytearray()
    os.set_blocking(master, False)
    with selectors.DefaultSelector() as poller:
        poller.register(0, selectors.EVENT_READ)
        poller.register(master, selectors.EVENT_READ)
        try:
            while True:
                for key, mask in poller.select():
                    if key.fd == 0:
                        chunk = os.read(0, 65536)
                        if not chunk:
                            return
                        pending.extend(chunk)
                        while b"\n" in pending:
                            line, _, pending = pending.partition(b"\n")
                            msg = json.loads(line)
                            if msg["type"] == "input":
                                queued.extend(msg["data"].encode())
                            elif msg["type"] == "resize":
                                resize_fd(master, int(msg["cols"]), int(msg["rows"]))
                        if len(queued) > 1048576 or len(pending) > 3200000:
                            return
                        if queued:
                            poller.modify(master, selectors.EVENT_READ | selectors.EVENT_WRITE)
                    else:
                        if mask & selectors.EVENT_READ:
                            chunk = os.read(master, 32768)
                            if not chunk:
                                return
                            sys.stdout.buffer.write(chunk)
                            sys.stdout.buffer.flush()
                        if mask & selectors.EVENT_WRITE:
                            del queued[:os.write(master, queued)]
                            if not queued:
                                poller.modify(master, selectors.EVENT_READ)
        except (OSError, ValueError, KeyError, TypeError, OverflowError):
            return
        finally:
            os.close(master)
            await reap(proc)


def resize_fd(fd, cols, rows):
    size = struct.pack("HHHH", min(250, max(2, rows)), min(500, max(2, cols)), 0, 0)
    fcntl.ioctl(fd, termios.TIOCSWINSZ, size)


UPLOAD_LIMIT = 2 * 1024**3
UPLOAD_CHUNK = 256 * 1024


def upload_info(body):
    session, path, name, size = (body.get(k) for k in ("session", "path", "name", "size"))
    require(isinstance(session, str) and re.fullmatch(r"aris|\$[0-9]{1,12}", session), "请先打开会话")
    require(isinstance(path, str) and path.isprintable() and len(path) <= 4096 and Path(path).is_absolute(),
            "请先打开目标目录")
    require(isinstance(name, str) and name and name.isprintable() and name == name.strip() and not name.startswith(".")
            and "/" not in name and "\\" not in name and len(name.encode()) <= 255,
            "请使用普通文件名，不含斜杠、首尾空格或开头的点")
    require(type(size) is int and 0 <= size <= UPLOAD_LIMIT, "单个文件不能超过 2 GiB")
    relative = body.get("relative", "")
    require(isinstance(relative, str) and len(relative) <= 3072 and not relative.startswith("/")
            and len(Path(relative).parts) <= 40 and all(
                p.isprintable() and not p.startswith(".") and "\\" not in p and len(p.encode()) <= 255
                for p in Path(relative).parts), "文件夹路径无效，不能包含隐藏目录或上级目录")
    resume = body.get("resume", "")
    require(isinstance(resume, str) and (not resume or re.fullmatch(r"[a-f0-9]{32}", resume)), "续传标识无效")
    return dict(session=session, path=path, name=name, size=size, relative=relative, resume=resume)


def upload_reply(**reply):
    print(json.dumps(reply), flush=True)


def prepare_upload(base, meta):
    path = Path(meta["path"])
    check_document_path(base, path)
    for part in Path(meta["relative"]).parts:
        child = path / part
        check_document_path(base, child)
        with open_directory(path) as parent:
            try:
                os.mkdir(part, 0o700, dir_fd=parent)
            except FileExistsError:
                pass
        path = child
    check_document_path(base, path / meta["name"])
    return path


def clean_parts(parent):
    # Only touch abandoned, unlocked partials from this uploader.
    with os.scandir(parent) as files:
        for entry in files:
            if not re.fullmatch(r"\.wb-resume-[a-f0-9]{64}", entry.name):
                continue
            try:
                if entry.stat(follow_symlinks=False).st_mtime >= time.time()-86400:
                    continue
                fd = os.open(entry.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    info = os.fstat(fd)
                    if stat.S_ISREG(info.st_mode) and info.st_mtime < time.time()-86400:
                        os.unlink(entry.name, dir_fd=parent)
                finally:
                    os.close(fd)
            except OSError:
                pass


async def upload_worker():
    """A private pipe carries one file in the same namespace as its tmux session."""
    pipe = sys.stdin.buffer
    try:
        meta = upload_info(json.loads(pipe.readline(65536)))
        name, size = meta["name"], meta["size"]
        base = await document_base(meta)
        path = prepare_upload(base, meta)
        with open_directory(path) as parent:
            try:
                os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                pass
            else:
                raise web.HTTPError(409, reason="同名文件或目录已存在，请改名后上传")
            resume = meta["resume"]
            if resume:
                clean_parts(parent)
                temp = ".wb-resume-" + hashlib.sha256(json.dumps([resume, name, size]).encode()).hexdigest()
            else:
                temp = ".wb-upload-" + secrets.token_hex(16)
            flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
            fd = os.open(temp, flags if resume else flags | os.O_EXCL, 0o600, dir_fd=parent)
            keep = False
            owned = False
            try:
                with os.fdopen(fd, "r+b") as stream:
                    info = os.fstat(fd)
                    require(stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and info.st_size <= size,
                            "续传记录异常")
                    try:
                        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    except BlockingIOError:
                        raise web.HTTPError(409, reason="文件正在上传，请稍后重试")
                    owned = True
                    hashes = []
                    while block := stream.read(8 * 1024**2):
                        hashes.append(hashlib.sha256(block).hexdigest())
                    received = stream.tell()
                    while True:
                        upload_reply(received=received, **({"hashes":hashes} if hashes else {}))
                        hashes = []
                        header = pipe.read(4)
                        if len(header) != 4:
                            keep = bool(resume and received)
                            return
                        length, = struct.unpack("!I", header)
                        if length == 0xffffffff:
                            return
                        if length == 0:
                            break
                        require(length <= UPLOAD_CHUNK and received + length <= size, "文件大小不匹配")
                        data = pipe.read(length)
                        if len(data) != length:
                            keep = bool(resume and received)
                            return
                        stream.write(data)
                        received += length
                    require(received == size, "文件未传输完整")
                    stream.flush()
                    os.fsync(fd)
                    # Recheck the binding and directory identity before publishing.
                    check_document_path(await document_base(meta), path / name)
                    with open_directory(path) as current:
                        require(os.path.samestat(os.fstat(current), os.fstat(parent))
                                and os.path.samestat(os.fstat(fd), os.stat(temp, dir_fd=parent, follow_symlinks=False)),
                                "目录或文件已变化，请重新上传")
                        try:
                            os.link(temp, name, src_dir_fd=parent, dst_dir_fd=current, follow_symlinks=False)
                        except FileExistsError:
                            raise web.HTTPError(409, reason="同名文件或目录已存在，请改名后上传")
            finally:
                try:
                    if owned and not keep:
                        os.unlink(temp, dir_fd=parent)
                except FileNotFoundError:
                    pass
        upload_reply(done=True, name=name, size=size)
    except web.HTTPError as exc:
        upload_reply(error=exc.reason or "无法上传，请检查目录和可用空间")
    except (OSError, ValueError):
        upload_reply(error="无法上传，请检查目录和可用空间")


class Upload(WebSocketHandler):
    """Authenticate before opening a writer. Only one bounded chunk is forwarded at a time."""
    token = proc = timer = None

    def check_origin(self, origin):
        return allowed(self.request)

    def open(self):
        self.token = self.get_cookie(COOKIE, "")
        if not (allowed(self.request) and self.request.headers.get("Origin") and authorized(self.token)):
            return self.close(4001)
        self.uid = LOGINS[self.token][2]
        if sum(isinstance(c, Upload) and c.uid == self.uid for c in CLIENTS) >= 4:
            return self.close(4008)
        CLIENTS.add(self)
        self.timer = asyncio.get_running_loop().call_later(15, self.close, 4008)

    async def start(self, message):
        require(isinstance(message, str) and len(message) <= 16384, "上传信息无效")
        body = json.loads(message)
        require(isinstance(body, dict) and isinstance(body.get("csrf"), str)
                and authorized(self.token, body["csrf"]), "登录状态已变化，请刷新", 403)
        meta = upload_info(body)
        if self.uid == 1:
            args = [sys.executable, "-I", "-B", str(WEB / "server.py"), "upload"]
        else:
            require_runtime()
            args = SPACES.execute(self.uid, "upload")
        self.proc = await asyncio.create_subprocess_exec(*args, stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        if not self.ws_connection or not authorized(self.token):
            self.stop_worker()
            return
        self.proc.stdin.write(json.dumps(meta).encode() + b"\n")

    async def on_message(self, message):
        if not authorized(self.token):
            return self.close(4001)
        self.timer.cancel()
        try:
            async with asyncio.timeout(90):
                if self.proc is None:
                    await self.start(message)
                    if self.proc is None:
                        return
                elif message == "cancel":
                    self.proc.stdin.write(struct.pack("!I", 0xffffffff))
                    await self.proc.stdin.drain()
                    return self.close(1000)
                elif message == "finish":
                    self.proc.stdin.write(struct.pack("!I", 0))
                else:
                    require(isinstance(message, bytes) and 0 < len(message) <= UPLOAD_CHUNK, "上传分块无效")
                    self.proc.stdin.write(struct.pack("!I", len(message)) + message)
                proc = self.proc
                await proc.stdin.drain()
                reply = json.loads(await proc.stdout.readline())
                require(isinstance(reply, dict), "上传响应无效")
        except web.HTTPError as exc:
            reply = dict(error=exc.reason or "上传失败")
        except (ValueError, OSError, TimeoutError):
            reply = dict(error="上传中断，请检查工作目录及可用空间")
        if not self.ws_connection or not authorized(self.token):
            return self.close(4001)
        try:
            await self.write_message(reply)
        except WebSocketClosedError:
            return
        if "error" in reply or reply.get("done"):
            self.close()
        else:
            self.timer = asyncio.get_running_loop().call_later(90, self.close, 4008)

    @staticmethod
    async def wait_worker(proc):
        try:
            await asyncio.wait_for(proc.wait(), 5)
        except TimeoutError:
            if proc.returncode is None:
                proc.kill()
            await proc.wait()

    def stop_worker(self):
        if self.proc:
            self.proc.stdin.close()
            asyncio.create_task(self.wait_worker(self.proc))
            self.proc = None

    def on_close(self):
        CLIENTS.discard(self)
        if self.timer:
            self.timer.cancel()
        self.stop_worker()


class Terminal(WebSocketHandler):
    remote = None

    async def open_remote(self, uid, kind):
        target = self.get_query_argument("id" if kind == "terminal" else "role", "")
        if kind == "terminal":
            if self.get_query_argument("target", "") != "local" or not re.fullmatch(r"\$[0-9]{1,12}", target):
                return self.close(4000)
        elif target not in ("main", "engineer", "writer", "superaris"):
            return self.close(4000)
        if not SPACES:
            return self.close(4001)
        self.remote = await asyncio.create_subprocess_exec(
            *SPACES.execute(uid, "attach", kind, target, str(self.cols), str(self.rows)), stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
        self.remote_task = asyncio.create_task(self.forward_output(self.remote))
        if not self.ws_connection or not authorized(self.token):
            self.remote.stdin.close()
            return self.close(4001)
        CLIENTS.add(self)

    async def forward_output(self, proc):
        decoder = codecs.getincrementaldecoder("utf-8")("replace")
        try:
            while chunk := await proc.stdout.read(32768):
                if not authorized(self.token):
                    self.close(4001)
                    break
                data = decoder.decode(chunk)
                if data:
                    await self.write_message(dict(type="output", data=data))
        except (WebSocketClosedError, OSError):
            pass
        finally:
            proc.stdin.close()
            if self.ws_connection:
                self.close(4000)
            try:
                await asyncio.wait_for(proc.wait(), 3)
            except TimeoutError:
                proc.kill()
                await proc.wait()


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
        uid = LOGINS[self.token][2]
        self.cols, self.rows = 120, 36
        if kind == "aris-terminal":
            # Start tmux at the measured pane size so its initial redraw fits.
            for name, maximum in (("cols", 500), ("rows", 250)):
                value = self.get_query_argument(name, "")
                if re.fullmatch(r"[0-9]{1,3}", value):
                    setattr(self, name, min(maximum, max(2, int(value))))
        if uid != 1:
            return await self.open_remote(uid, kind)
        try:
            if kind == "terminal":
                require(self.get_query_argument("target", "") == "local")
                target = self.get_query_argument("id", "")
                await session_by_id(target)
                mux = TMUX
            else:
                role = self.get_query_argument("role", "")
                await attach_aris(role)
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
            self.resize(self.cols, self.rows)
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
        resize_fd(self.fd, cols, rows)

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

    async def on_message(self, message):
        if not authorized(self.token):
            return self.close(4001)
        if self.remote is not None:
            try:
                msg = json.loads(message)
                if msg["type"] in ("input", "resize"):
                    self.remote.stdin.write(json.dumps(msg).encode() + b"\n")
                    await self.remote.stdin.drain()
            except (ValueError, TypeError, KeyError, OSError):
                self.close(1008)
            return
        if self.fd is None:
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
        if self.remote is not None:
            self.remote.stdin.close()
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
    global DB, SPACES
    with (STATE / "server.lock").open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        if not PASSWD.exists():
            sys.exit("请先运行 ./web init")
        DB = Accounts(STATE)
        if os.getenv("WB_MULTIUSER") == "1":
            SPACES = Workspaces(KEY, STATE, os.environ["WB_WORKER_ROOT"], DB.workspace_key)
        static = r"/(|superaris|aris|app\.js|device\.js|upload\.js|document-links\.js|(?:themes|documents|files|panes|lab|suite|tasks)\.(?:css|js)|scroll\.js|style\.css|aris(?:-records|-launch|-terminal|-reader)?\.js|aris(?:-records|-start)?\.css|vendor/(?:katex\.js|xterm\.js|addon-fit\.js|xterm\.css))"
        app = web.Application(
            [(static, Static), (r"/api/(.+)", Api), (r"/upload", Upload), (r"/(terminal|aris-terminal)", Terminal)],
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
    if action == "upload":
        asyncio.run(upload_worker())
        return
    if action in ("ready", "rpc", "attach"):
        if os.environ.get("WB_WORKER") != "1":
            sys.exit(1)
        if action == "ready":
            if os.geteuid() == 0 or not os.access(HOME, os.W_OK):
                sys.exit(1)
            subprocess.run([*TMUX, "-V"], env=ENV, check=True)
        elif action == "rpc":
            asyncio.run(rpc())
        else:
            asyncio.run(attach(sys.argv[2], sys.argv[3], *map(int, sys.argv[4:6])))
        return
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
