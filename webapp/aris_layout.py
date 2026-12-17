"""Detach one project from a stopped Herdr session under the caller's ARIS lock."""
import json
import os
import re
import secrets
import stat
from contextlib import ExitStack, contextmanager
from pathlib import Path


def _prune(raw, project, workspace_id):
    try:
        state = json.loads(raw)
    except (ValueError, RecursionError) as exc:
        raise ValueError("无法读取 Herdr 布局，请先检查会话。") from exc
    spaces = state.get("workspaces") if isinstance(state, dict) else None
    if not isinstance(spaces, list) or state.get("version") != 3 or not all(isinstance(s, dict) for s in spaces):
        raise ValueError("Herdr 布局格式不受支持。")
    candidates = [i for i, s in enumerate(spaces)
                  if (workspace_id and s.get("id") == workspace_id) or s.get("identity_cwd") == str(project)]
    if not candidates:
        return None
    i = candidates[0]
    if (not workspace_id or len(candidates) != 1 or spaces[i].get("id") != workspace_id
            or spaces[i].get("identity_cwd") != str(project)):
        raise ValueError("Herdr 工作区编号与项目目录无法唯一匹配，请先核对布局。")
    spaces.pop(i)
    for key in ("active", "selected"):
        index = state.get(key)
        if type(index) is not int or not 0 <= index <= len(spaces):
            raise ValueError("Herdr 布局中的选中位置无效。")
        state[key] = min(index - (index > i), max(0, len(spaces) - 1))
    return json.dumps(state, ensure_ascii=False, indent=2).encode()


def _offline(fd):
    # The two sockets exist only while the named server is live or still shutting down.
    for name in ("herdr.sock", "herdr-client.sock"):
        try:
            os.stat(name, dir_fd=fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        raise ValueError("Herdr 服务仍在运行或尚未完全退出，请先停止后重试。")


def _write(fd, name, data):
    flags = os.O_CREAT | os.O_EXCL | os.O_WRONLY | os.O_NOFOLLOW
    with os.fdopen(os.open(name, flags, 0o600, dir_fd=fd), "wb") as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())


def _prepare(fd, project, workspace_id):
    _offline(fd)
    try:
        src = os.open("session.json", os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    except FileNotFoundError:
        return None
    with os.fdopen(src, "rb") as stream:
        before = os.fstat(src)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1:
            raise ValueError("Herdr 布局文件不是独立普通文件。")
        original = stream.read(16 * 1024 * 1024 + 1)
        if len(original) > 16 * 1024 * 1024:
            raise ValueError("Herdr 布局过大，请检查会话文件。")
    changed = _prune(original, project, workspace_id)
    if changed is None:
        return None
    backup = "session.before-delete-" + secrets.token_hex(12) + ".json"
    tmp = "." + backup + ".tmp"
    _write(fd, backup, original)
    _write(fd, tmp, changed)
    try:
        _offline(fd)
        current = os.stat("session.json", dir_fd=fd, follow_symlinks=False)
        if not os.path.samestat(before, current) or before.st_ctime_ns != current.st_ctime_ns:
            raise ValueError("Herdr 布局刚刚发生变化，请重试。")
        os.replace(tmp, "session.json", src_dir_fd=fd, dst_dir_fd=fd)
    except BaseException:
        os.unlink(tmp, dir_fd=fd)
        raise
    return backup


@contextmanager
def detach_layout(group, project, info):
    """Yield an optional backup path, restoring the original if project removal fails."""
    if not re.fullmatch(r"[A-Za-z0-9_-]+", group) or not project.is_absolute():
        raise ValueError("Herdr 会话名或项目路径无效。")
    if info and (info.get("session") != group or info.get("project") != str(project)
                 or info.get("host", "herdr") != "herdr"):
        raise ValueError("工作台绑定与当前项目不符。")
    workspace_id = info.get("workspace_id") if info else None
    if workspace_id is not None and (not isinstance(workspace_id, str) or not re.fullmatch(r"w[0-9]+", workspace_id)):
        raise ValueError("Herdr 工作区编号无效。")
    config = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config")
    directory = config / "herdr" / "sessions" / group
    if not directory.is_absolute() or ".." in directory.parts:
        raise ValueError("Herdr 布局目录无效。")
    with ExitStack() as stack:
        fd = backup = None
        try:
            # Pin each directory before descending, including the config root.
            for part in directory.parts:
                fd = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                stack.callback(os.close, fd)
        except FileNotFoundError:
            pass
        except OSError as exc:
            raise ValueError("无法访问 Herdr 布局目录，请检查权限和符号链接。") from exc
        else:
            try:
                backup = _prepare(fd, project, workspace_id)
            except OSError as exc:
                raise ValueError("无法安全备份或修改 Herdr 布局，请检查会话目录。") from exc
        try:
            yield directory / backup if backup else None
        except BaseException:
            if backup:
                _offline(fd)
                os.replace(backup, "session.json", src_dir_fd=fd, dst_dir_fd=fd)
            raise
