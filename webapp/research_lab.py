"""Project-local experiment notes, sampled training metrics and source snapshots."""
import base64
import csv
import fcntl
import io
import json
import math
import os
from pathlib import Path
import re
import secrets
import stat
import time
import zipfile

from tornado.web import HTTPError

STORE = '.workbench-lab'
INDEX = 'experiments.json'
CODE = set('py pyw ipynb c cc cpp h hpp cu cuh f f90 rs go jl r m js ts jsx tsx java kt sh bash zsh lua '
           'tex bib md sql css html yaml yml json toml ini cfg conf xml cmake'.split())
SKIP = {'node_modules', '__pycache__', 'venv', 'dist', 'build', 'site-packages'}
METRIC = re.compile(r"""(?<![\w./-])([a-zA-Z_\u4e00-\u9fff][\w./-]{0,63})['"]?\s{0,8}(?::|=|：|\s)\s{0,8}"""
                    r"""([-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[Ee][-+]?\d+)?)""")
MAX_LOG = 8 * 1024 * 1024
MAX_ARCHIVE = 64 * 1024 * 1024


def require(condition, message, status=400):
    if not condition:
        raise HTTPError(status, reason=message)


def regular(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
    if not stat.S_ISREG(os.fstat(fd).st_mode):
        os.close(fd)
        raise HTTPError(400, reason='只能读取普通文件')
    return os.fdopen(fd, 'rb')


def create(parent, name):
    fd = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=parent)
    return os.fdopen(fd, 'wb')


def metric_rows(raw, ext):
    if ext in ('.csv', '.tsv'):
        rows = csv.reader(io.StringIO(raw), delimiter='\t' if ext == '.tsv' else ',')
        first = next(rows, [])
        require(0 < len(first) <= 512, '表格缺少标题，或列数超过 512')
        fields = [key.strip()[:80] or f'列 {i + 1}' for i, key in enumerate(first)]
        for row in rows:
            yield zip(fields, row)
    else:
        for line in raw.splitlines():
            yield METRIC.findall(line[:16384])


def curve(base, body, open_directory, check_path):
    name = body.get('path')
    require(isinstance(name, str) and name.isprintable() and not Path(name).is_absolute(), '请选择项目中的训练日志')
    path = base / name
    ext = path.suffix.lower()
    require(ext in ('.csv', '.tsv', '.log', '.txt', '.jsonl'), '请选择 CSV、TSV 或文本日志')
    check_path(base, path)
    with open_directory(path.parent) as parent, regular(parent, path.name) as stream:
        size = os.fstat(stream.fileno()).st_size
        header = b''
        if size > MAX_LOG:
            if ext in ('.csv', '.tsv'):
                header = stream.readline(65536)
            stream.seek(-MAX_LOG, os.SEEK_END)
            stream.readline(MAX_LOG)
        raw = (header + stream.read(MAX_LOG)).decode('utf-8-sig', errors='replace')
    fields = {}
    xkey = body.get('x')
    key = body.get('metric')
    for item in (xkey, key):
        require(item is None or isinstance(item, str), '指标名称无效')
    points = []
    for i, pairs in enumerate(metric_rows(raw, ext), 1):
        if i > 200000:
            raise HTTPError(400, reason='训练记录过多，请截取不超过 20 万行再绘图')
        row = {}
        for field, value in pairs:
            try:
                n = float(value)
            except ValueError:
                continue
            if math.isfinite(n) and abs(n) < 1e100:
                row[field] = n
                if len(fields) < 128:
                    fields[field] = None
        if not row:
            continue
        if xkey is None:
            xkey = next((k for k in row if k.lower() in ('step', 'epoch', 'iter', 'iteration', 'global_step', '轮次', '步数')), '')
        if not key:
            key = next((k for k in row if 'loss' in k.lower()), next((k for k in row if k != xkey), None))
        if key in row and (not xkey or xkey in row):
            points.append((row[xkey] if xkey else i, row[key]))
    require(fields, '未找到数值指标，请使用带标题的表格，或带有 loss=0.1 等数值的文本日志')
    metric = key if key in fields else None
    result = dict(fields=list(fields), metric=metric, x=xkey, total=len(points), partial=size > MAX_LOG)
    if not points:
        return dict(result, points=[])
    values = [p[1] for p in points]
    # Preserve local extrema, endpoints and ordering instead of dropping narrow spikes.
    if len(points) > 1500:
        indices = {0, len(points) - 1}
        step = math.ceil(len(points) / 749)
        for i in range(0, len(points), step):
            span = range(i, min(i + step, len(points)))
            indices.update((min(span, key=values.__getitem__), max(span, key=values.__getitem__)))
        points = [points[i] for i in sorted(indices)]
    return dict(result, points=points, minimum=min(values), maximum=max(values), last=values[-1])


def snapshot(base, root, store, key, check_path):
    total = count = 0
    with create(store, key + '.zip') as out, zipfile.ZipFile(out, 'w', zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
        for idx, (directory, dirs, names, fd) in enumerate(os.fwalk('.', dir_fd=root, follow_symlinks=False)):
            require(idx < 5000 and len(Path(directory).parts) < 60, '项目目录过多或过深，无法生成快照')
            dirs[:] = sorted(d for d in dirs if not d.startswith('.') and d not in SKIP and d.isprintable() and "\\" not in d)
            for name in names:
                if name.startswith('.') or not name.isprintable() or '\\' in name:
                    continue
                if Path(name).suffix.lower()[1:] not in CODE and name not in ('Makefile', 'Dockerfile', 'requirements.txt', 'CMakeLists.txt'):
                    continue
                item = Path(directory) / name
                check_path(base, base / item)
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if not stat.S_ISREG(info.st_mode):
                    continue
                require(total + info.st_size <= MAX_ARCHIVE and count < 2000, '快照最多收录 2,000 个文件、64 MiB 源文件')
                with regular(fd, name) as stream, archive.open(str(item), 'w') as member:
                    require(os.path.samestat(info, os.fstat(stream.fileno())), '文件已变化，请重试', 409)
                    while chunk := stream.read(256 * 1024):
                        total += len(chunk)
                        require(total <= MAX_ARCHIVE, '快照源文件不能超过 64 MiB')
                        member.write(chunk)
                    require(info.st_mtime_ns == os.fstat(stream.fileno()).st_mtime_ns, '文件已变化，请重试', 409)
                count += 1
        require(count, '未找到可保存的源代码或配置文件')
    return count, total


def field(body, key, limit):
    text = body.get(key, '')
    require(isinstance(text, str) and len(text) <= limit, '记录过长')
    return text.strip()


def records(base, root, store, body, check_path):
    op = body.get('op')
    try:
        with regular(store, INDEX) as stream:
            raw = stream.read(300001)
            require(len(raw) <= 300000, '实验索引过大')
            index = json.loads(raw)
            require(isinstance(index, dict) and all(isinstance(index.get(k), list)
                    for k in ('runs', 'snapshots')), '实验索引损坏')
    except FileNotFoundError:
        index = dict(runs=[], snapshots=[])
    if op == 'list':
        return index
    if op == 'export':
        key, offset = body.get('id'), body.get('offset', 0)
        require(isinstance(key, str) and re.fullmatch('[0-9a-f]{24}', key)
                and any(item['id'] == key for item in index['snapshots']), '找不到该快照')
        with regular(store, key + '.zip') as stream:
            size = os.fstat(stream.fileno()).st_size
            require(type(offset) is int and 0 <= offset < size < MAX_ARCHIVE + 4 * 1024**2, '快照大小或读取位置异常')
            stream.seek(offset)
            return dict(size=size, data=base64.b64encode(stream.read(1024 * 1024)).decode('ascii'))
    require(op in ('save', 'snapshot'), '未知操作')
    title = field(body, 'title', 100)
    require(title and title.isprintable(), '请输入名称')
    key = secrets.token_hex(12)
    now = int(time.time())
    if op == 'save':
        record = dict(id=key, created=now, title=title, params=field(body, 'params', 1600),
                      result=field(body, 'result', 2000), log=field(body, 'log', 1024), version=1)
        if body.get('id'):
            prior = next((r for r in index['runs'] if r['id'] == body['id']), None)
            require(prior and prior['version'] == body.get('version'), '该记录已更新，请刷新后重试', 409)
            record.update(id=prior['id'], version=prior['version'] + 1, created=prior['created'], updated=now)
            index['runs'].remove(prior)
        index['runs'].insert(0, record)
    temp = key + '.tmp'
    try:
        if op == 'snapshot':
            count, total = snapshot(base, root, store, key, check_path)
            index['snapshots'].insert(0, dict(id=key, title=title, created=now, count=count, size=total))
        raw = json.dumps(index, ensure_ascii=False).encode()
        require(len(raw) <= 300000, '实验索引已满，请先归档项目记录')
        with create(store, temp) as out:
            out.write(raw)
            out.flush()
            os.fsync(out.fileno())
        os.replace(temp, INDEX, src_dir_fd=store, dst_dir_fd=store)
        return index
    except Exception:
        for name in (temp, key + '.zip'):
            try:
                os.unlink(name, dir_fd=store)
            except FileNotFoundError:
                pass
        raise


def action(base, body, open_directory, check_path):
    require(body.get('project') == str(base), '当前项目已切换，请刷新后重试', 409)
    check_path(base, base)
    try:
        if body.get('op') == 'curve':
            return curve(base, body, open_directory, check_path)
        with open_directory(base) as root:
            try:
                store = os.open(STORE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=root)
            except FileNotFoundError:
                if body.get('op') == 'list':
                    return dict(runs=[], snapshots=[])
                try:
                    os.mkdir(STORE, 0o700, dir_fd=root)
                except FileExistsError:
                    pass
                store = os.open(STORE, os.O_DIRECTORY | os.O_RDONLY | os.O_NOFOLLOW, dir_fd=root)
            try:
                fcntl.flock(store, fcntl.LOCK_EX | fcntl.LOCK_NB)
                return records(base, root, store, body, check_path)
            finally:
                os.close(store)
    except (OSError, ValueError, TypeError, KeyError, csv.Error, RecursionError) as exc:
        raise HTTPError(400, reason='读取或写入失败，请检查文件、目录权限和实验索引') from exc
