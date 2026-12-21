"""File manager operations. All I/O runs in the active workspace's mount namespace."""
import base64
import ctypes
import fcntl
import hashlib
import os
from contextlib import contextmanager
from pathlib import Path
import re
import secrets
import shutil
import stat
import zipfile
import zlib

from tornado.web import HTTPError

MAX_EDIT = 256 * 1024
MAX_ARCHIVE = 128 * 1024**2
MAX_ITEMS = 2048
CHUNK = 1024**2
DIR = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
NEW = os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | os.O_WRONLY
TRASH = ".wb-trash"


def require(condition, message, code=400):
    if not condition:
        raise HTTPError(code, reason=message)


def component(name):
    require(isinstance(name, str) and name and name.isprintable() and name.strip() == name
            and not name.startswith(".") and "/" not in name and "\\" not in name
            and len(name.encode()) <= 255, "名称不能隐藏或包含斜杠、首尾空格")
    return name


def token(raw):
    require(isinstance(raw, str) and re.fullmatch("[0-9a-f]{32}", raw), "记录已失效")
    return raw


def rename(fd, name, out, target):
    # Linux renameat2(RENAME_NOREPLACE) protects both files and directories when
    # a terminal creates the destination between a check and a rename.
    libc = ctypes.CDLL(None, use_errno=True)
    require(hasattr(libc, "renameat2"), "当前系统不支持安全重命名")
    if libc.renameat2(fd, name.encode(), out, target.encode(), 1):
        code = ctypes.get_errno()
        raise OSError(code, os.strerror(code))


@contextmanager
def subdir(parent, name, create=False):
    if create:
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
    child = os.open(name, DIR, dir_fd=parent)
    try:
        yield child
    finally:
        os.close(child)


def info(parent, name):
    data = os.stat(name, dir_fd=parent, follow_symlinks=False)
    require(stat.S_ISDIR(data.st_mode) or stat.S_ISREG(data.st_mode), "不能操作符号链接或特殊文件")
    return data


@contextmanager
def regular(parent, name):
    require(stat.S_ISREG(info(parent, name).st_mode), "请选择普通文件")
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    with os.fdopen(fd, "rb") as stream:
        require(stat.S_ISREG(os.fstat(fd).st_mode), "文件已变化，请刷新", 409)
        yield stream


@contextmanager
def stage(fd):
    # Only publish complete results. rmtree uses descriptor-relative traversal.
    name = ".wb-job-" + secrets.token_hex(16)
    os.mkdir(name, 0o700, dir_fd=fd)
    try:
        with subdir(fd, name) as tmp:
            yield tmp
    finally:
        shutil.rmtree(name, dir_fd=fd)


def inspect_tree(parent, name, path, check, budget, depth=0):
    check(path)
    budget[0] += 1
    require(depth < 40 and budget[0] <= MAX_ITEMS, "目录层级过深或文件数超过 2048")
    data = info(parent, name)
    if stat.S_ISDIR(data.st_mode):
        with subdir(parent, name) as child, os.scandir(child) as entries:
            for entry in entries:
                component(entry.name)
                inspect_tree(child, entry.name, path / entry.name, check, budget, depth+1)


def pack(out, parent, names, path, check):
    # Reopen every component without following symlinks, even after selection.
    remaining = MAX_ARCHIVE
    count = 0
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
        def add(fd, name, relative):
            nonlocal count, remaining
            check(path / relative)
            count += 1
            require(count <= MAX_ITEMS and len(relative.parts) <= 40, "打包最多支持 2048 项、40 层目录")
            if stat.S_ISDIR(info(fd, name).st_mode):
                archive.mkdir(str(relative) + "/", mode=0o700)
                with subdir(fd, name) as folder, os.scandir(folder) as entries:
                    for entry in entries:
                        if not entry.name.startswith("."):
                            add(folder, component(entry.name), relative / entry.name)
            else:
                with regular(fd, name) as src, archive.open(str(relative), "w") as dest:
                    require(os.fstat(src.fileno()).st_size <= remaining, "打包总大小不能超过 128 MiB")
                    while chunk := src.read(CHUNK):
                        remaining -= len(chunk)
                        require(remaining >= 0, "打包总大小不能超过 128 MiB")
                        dest.write(chunk)
        for item in names:
            add(parent, component(item), Path(item))


def unpack(src, out):
    with zipfile.ZipFile(src) as archive:
        require(0 < len(archive.filelist) <= MAX_ITEMS, "压缩包为空或文件数超过 2048")
        remaining = MAX_ARCHIVE
        for item in archive.infolist():
            parts = item.filename.rstrip("/").split("/")
            mode = stat.S_IFMT(item.external_attr >> 16)
            require(len(parts) <= 40 and mode in (0, stat.S_IFREG, stat.S_IFDIR) and not item.flag_bits & 1
                    and item.compress_type in (zipfile.ZIP_STORED, zipfile.ZIP_DEFLATED),
                    "不支持加密、特殊类型或目录过深的 ZIP")
            for part in parts:
                component(part)
            require(item.file_size <= remaining, "解压后总大小不能超过 128 MiB")
            fd = os.dup(out)
            try:
                for part in parts if item.is_dir() else parts[:-1]:
                    try:
                        os.mkdir(part, 0o700, dir_fd=fd)
                    except FileExistsError:
                        pass
                    child = os.open(part, DIR, dir_fd=fd)
                    os.close(fd)
                    fd = child
                if not item.is_dir():
                    with archive.open(item) as source, os.fdopen(os.open(parts[-1], NEW, 0o600, dir_fd=fd), "wb") as dest:
                        while block := source.read(CHUNK):
                            remaining -= len(block)
                            require(remaining >= 0, "解压后总大小不能超过 128 MiB")
                            dest.write(block)
            finally:
                os.close(fd)


def copy_item(parent, name, out, target, path, check, budget, depth=0):
    check(path)
    budget[0] -= 1
    require(depth < 40 and budget[0] >= 0, "复制最多支持 2048 项、40 层目录")
    if stat.S_ISDIR(info(parent, name).st_mode):
        os.mkdir(target, 0o700, dir_fd=out)
        with subdir(parent, name) as src, subdir(out, target) as dst, os.scandir(src) as entries:
            for entry in entries:
                component(entry.name)
                copy_item(src, entry.name, dst, entry.name, path / entry.name, check, budget, depth+1)
    else:
        with regular(parent, name) as src, os.fdopen(os.open(target, NEW, 0o600, dir_fd=out), "wb") as dest:
            while data := src.read(CHUNK):
                budget[1] -= len(data)
                require(budget[1] >= 0, "复制总大小不能超过 128 MiB")
                dest.write(data)
            os.fchmod(dest.fileno(), os.fstat(src.fileno()).st_mode & 0o700)


def version(st):
    return f"{st.st_dev}-{st.st_ino}-{st.st_mtime_ns}-{st.st_size}"


def editable(fd, name):
    with regular(fd, name) as stream:
        st = os.fstat(stream.fileno())
        data = stream.read(MAX_EDIT + 1)
        require(len(data) <= MAX_EDIT and b"\0" not in data, "仅支持 256 KiB 以内的 UTF-8 文本")
        try:
            data.decode()
        except UnicodeError:
            raise HTTPError(400, reason="请使用 UTF-8 文本")
        return data, version(st) + "-" + hashlib.sha256(data).hexdigest(), st.st_mode


def save(fd, name, body):
    # Small requests also work through gateways limited to 16 KiB.
    offset, final = body.get("offset"), body.get("final")
    require(type(offset) is int and 0 <= offset <= MAX_EDIT and type(final) is bool
            and isinstance(body.get("data"), str), "保存参数无效")
    data = base64.b64decode(body["data"], validate=True)
    require(offset + len(data) <= MAX_EDIT and (data or final), "保存内容为空或超过 256 KiB")
    key = token(body.get("key")) if offset else secrets.token_hex(16)
    tmp = ".wb-edit-" + key
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    try:
        flags = os.O_NOFOLLOW | os.O_NONBLOCK | os.O_WRONLY | os.O_APPEND if offset else NEW
        with os.fdopen(os.open(tmp, flags, 0o600, dir_fd=fd), "ab") as stream:
            st = os.fstat(stream.fileno())
            require(stat.S_ISREG(st.st_mode) and st.st_nlink == 1 and st.st_size == offset,
                    "保存中断，请重试", 409)
            stream.write(data)
            if not final:
                return dict(key=key)
            stream.flush()
            os.fsync(stream.fileno())
        editable(fd, tmp)
        _, previous, mode = editable(fd, name)
        require(body.get("revision") == previous, "文件已被其他程序修改，请复制未保存的内容后重新打开", 409)
        os.chmod(tmp, mode & 0o777, dir_fd=fd, follow_symlinks=False)
        os.replace(tmp, name, src_dir_fd=fd, dst_dir_fd=fd)
        return {}
    except BaseException:
        try:
            os.unlink(tmp, dir_fd=fd)
        except FileNotFoundError:
            pass
        raise
    finally:
        fcntl.flock(fd, fcntl.LOCK_UN)


def download(fd, name, body):
    offset = body.get("offset", 0)
    require(type(offset) is int and offset >= 0, "下载位置无效")
    with regular(fd, name) as src:
        st = os.fstat(src.fileno())
        require(offset <= st.st_size <= MAX_ARCHIVE + 4 * CHUNK, "文件过大，请通过终端传输")
        require(not offset or body.get("revision") == version(st), "文件已变化，请重新下载", 409)
        src.seek(offset)
        block = src.read(min(CHUNK, st.st_size - offset))
        require(len(block) == min(CHUNK, st.st_size - offset) and version(os.fstat(src.fileno())) == version(st),
                "文件已变化，请重新下载", 409)
        return dict(data=base64.b64encode(block).decode(), size=st.st_size, revision=version(st))


def action(base, body, open_directory, check_document_path):
    raw = body.get("path")
    require(isinstance(raw, str) and raw.isprintable() and Path(raw).is_absolute(), "请打开目标目录")
    path = Path(raw)
    op = body.get("op")

    def check(item):
        check_document_path(base, item)

    check(path)
    with open_directory(path) as fd:
        if op == "trash-list":
            try:
                with subdir(fd, TRASH) as trash:
                    items = []
                    for key in os.listdir(trash):
                        if not re.fullmatch("[0-9a-f]{32}", key):
                            continue
                        with subdir(trash, key) as record:
                            for entry in os.listdir(record):
                                component(entry)
                                items.append(dict(name=entry, key=key, time=int(os.fstat(record).st_mtime)))
                                if len(items) == 500:
                                    break
                        if len(items) == 500:
                            break
                    return dict(items=sorted(items, key=lambda e:-e["time"]))
            except FileNotFoundError:
                return dict(items=[])
        if op == "batch-part":
            tmp = ".wb-export-" + token(body.get("key"))
            result = download(fd, tmp, body)
            if body.get("offset", 0) + CHUNK >= result["size"]:
                os.unlink(tmp, dir_fd=fd)
            return result
        if op in ("zip", "batch"):
            names = body.get("names")
            require(isinstance(names, list) and 1 <= len(names) <= 200, "请勾选 1 至 200 项")
            key = secrets.token_hex(16)
            target = ".wb-export-" + key if op == "batch" else component(body.get("target"))
            if op == "zip":
                require(target.lower().endswith(".zip"), "压缩文件名应以 .zip 结尾")
                check(path / target)
            with stage(fd) as tmp:
                with os.fdopen(os.open("pack", NEW, 0o600, dir_fd=tmp), "wb") as stream:
                    pack(stream, fd, names, path, check)
                rename(tmp, "pack", fd, target)
            return dict(key=key)
        name = component(body.get("name"))
        check(path / name)
        if op == "mkdir":
            os.mkdir(name, 0o700, dir_fd=fd)
        elif op == "create":
            os.close(os.open(name, NEW, 0o600, dir_fd=fd))
        elif op == "download":
            return download(fd, name, body)
        elif op == "edit":
            data, revision, _ = editable(fd, name)
            return dict(data=base64.b64encode(data).decode(), revision=revision)
        elif op == "save":
            return save(fd, name, body)
        elif op in ("move", "copy"):
            target = body.get("target")
            require(isinstance(target, str) and target.isprintable(), "请输入新路径")
            dest = path / target
            component(dest.name)
            check(dest)
            require(dest != base and not dest.is_relative_to(path / name), "不能移动或复制到自身")
            with open_directory(dest.parent) as out:
                if op == "move":
                    inspect_tree(fd, name, path / name, check, [0])
                    rename(fd, name, out, dest.name)
                else:
                    with stage(out) as tmp:
                        copy_item(fd, name, tmp, "copy", path / name, check, [MAX_ITEMS, MAX_ARCHIVE])
                        rename(tmp, "copy", out, dest.name)
        elif op == "unzip":
            target = component(body.get("target"))
            check(path / target)
            require(name.lower().endswith(".zip"), "请选择 ZIP 文件")
            try:
                with stage(fd) as tmp, regular(fd, name) as stream:
                    require(os.fstat(stream.fileno()).st_size <= MAX_ARCHIVE + 4*CHUNK, "压缩包过大")
                    os.mkdir("contents", 0o700, dir_fd=tmp)
                    with subdir(tmp, "contents") as out:
                        unpack(stream, out)
                    rename(tmp, "contents", fd, target)
            except (zipfile.BadZipFile, ValueError, EOFError, NotImplementedError, zlib.error):
                raise HTTPError(400, reason="ZIP 文件无效或不受支持")
        elif op == "trash":
            inspect_tree(fd, name, path / name, check, [0])
            key = secrets.token_hex(16)
            with subdir(fd, TRASH, create=True) as trash:
                os.mkdir(key, 0o700, dir_fd=trash)
                with subdir(trash, key) as record:
                    rename(fd, name, record, name)
        elif op == "restore":
            key = token(body.get("key"))
            with subdir(fd, TRASH) as trash:
                with subdir(trash, key) as record:
                    inspect_tree(record, name, path / name, check, [0])
                    rename(record, name, fd, name)
                os.rmdir(key, dir_fd=trash)
        else:
            raise HTTPError(400, reason="未知的文件操作")
        return dict(ok=True)
