"""Read-only host and per-workspace metrics, shared across active browsers."""
import asyncio
from collections import deque
import os
from pathlib import Path
import shutil
import subprocess
import time

_lock = asyncio.Lock()
_history = deque(maxlen=120)
_cache = None
_ticks = None
_processes = {}
_last = 0


def output(args, env=None):
    try:
        return subprocess.check_output(args, text=True, stderr=subprocess.DEVNULL, env=env,
                                       timeout=2).strip().splitlines()
    except (subprocess.SubprocessError, OSError, UnicodeError):
        return []


def number(value):
    try:
        return float(value)
    except ValueError:
        return None


def gpu_stats():
    gpus, memory = [], {}
    fields = "index,name,memory.total,memory.used,utilization.gpu,temperature.gpu,power.draw"
    cli = ["/usr/bin/nvidia-smi", "--format=csv,noheader,nounits"]
    for line in output(cli + ["--query-gpu=" + fields]):
        values = line.split(", ")
        if len(values) != 7 or not values[0].isdigit():
            continue
        total, used, load, temperature, watts = map(number, values[2:])
        gpus.append(dict(index=int(values[0]), name=values[1], total=total, used=used,
                         load=load, temperature=temperature, watts=watts))
    if gpus:
        for line in output(cli + ["--query-compute-apps=pid,used_gpu_memory"]):
            pid, _, size = line.partition(", ")
            if pid.isdigit():
                memory[int(pid)] = memory.get(int(pid), 0) + (number(size) or 0)
    return gpus, memory


def proc_tree():
    children, procs = {}, {}
    for item in Path("/proc").iterdir():
        if not item.name.isdigit():
            continue
        try:
            p = (item / "stat").read_bytes().rsplit(b") ", 1)[1].split()
            pid = int(item.name)
            children.setdefault(int(p[1]), []).append(pid)
            procs[pid] = (int(p[19]), int(p[11]) + int(p[12]), int(p[21]))
        except (IndexError, OSError, ValueError):
            continue
    return children, procs


def sample(accounts, spaces, root, tmux, aris, env):
    global _last, _ticks, _processes
    now = time.monotonic()
    cpu = list(map(int, Path("/proc/stat").read_text().splitlines()[0].split()[1:9]))
    ticks = (sum(cpu), cpu[3] + cpu[4])
    load = None
    if _ticks and ticks[0] > _ticks[0]:
        load = round(100 * (1 - (ticks[1] - _ticks[1]) / (ticks[0] - _ticks[0])), 1)
    _ticks = ticks
    mem = {k: int(v.split()[0])*1024 for k, v in
           (line.split(":", 1) for line in Path("/proc/meminfo").read_text().splitlines())}
    disk = shutil.disk_usage(root)
    gpus, gpu_memory = gpu_stats()
    roots = {1: []}
    for cmd in (tmux, aris):
        roots[1].extend(int(p) for p in output([*cmd, "list-panes", "-a", "-F", "#{pane_pid}"], env)
                        if p.isdigit())
    users = {u["id"]:u["username"] for u in accounts if u["status"] == "active"}
    if spaces:
        owners = {spaces.name(uid):uid for uid in users if uid != 1}
        names = output(["/usr/bin/docker", "ps", "--filter", "name="+spaces.network+"-u", "--format", "{{.Names}}"])
        known = [n for n in names if n in owners]
        if known:
            for record in output(["/usr/bin/docker", "inspect", "-f", "{{.Name}} {{.State.Pid}}", *known]):
                name, _, pid = record.lstrip("/").partition(" ")
                if name in owners and pid.isdigit() and int(pid):
                    roots[owners[name]] = [int(pid)]
    children, procs = proc_tree()
    rows = []
    cores = len(os.sched_getaffinity(0))
    for uid, username in users.items():
        pending, seen = list(roots.get(uid, ())), set()
        rss = delta = vram = 0
        while pending:
            pid = pending.pop()
            if pid in seen or pid not in procs:
                continue
            seen.add(pid)
            pending.extend(children.get(pid, ()))
            start, used, pages = procs[pid]
            prev = _processes.get(pid)
            if prev and prev[0] == start:
                delta += max(0, used-prev[1])
            rss += pages * os.sysconf("SC_PAGE_SIZE")
            vram += gpu_memory.get(pid, 0)
        percent = (100*delta/os.sysconf("SC_CLK_TCK")/(now-_last)/cores) if _last else None
        rows.append(dict(id=uid, username=username, cpu=round(percent, 2) if percent is not None else None,
                         rss=rss, vram=vram, processes=len(seen)))
    _processes, _last = procs, now
    stamp = int(time.time())
    _history.append(dict(time=stamp, cpu=load, gpu=[g["load"] for g in gpus]))
    return dict(time=stamp, cpu=load, cores=cores, memory=mem["MemTotal"], available=mem["MemAvailable"],
                disk=disk.total, free=disk.free, gpus=gpus, users=rows, history=list(_history))


async def snapshot(uid, accounts, spaces, root, tmux, aris, env):
    global _cache
    async with _lock:
        if _cache is None or time.monotonic()-_last >= 4:
            _cache = await asyncio.to_thread(sample, accounts, spaces, root, tmux, aris, env)
        return {**_cache, "users": [u for u in _cache["users"] if uid == 1 or u["id"] == uid]}
