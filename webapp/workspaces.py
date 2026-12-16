"""Lifecycle of unprivileged Linux workspaces. Only the gateway calls Docker."""
import asyncio
import json
import logging
import os
import re
from pathlib import Path

IMAGE = "tmux-workbench-runtime:phl"
DOCKER = "/usr/bin/docker"
APP = "/opt/workbench"
WORKER = ["/usr/bin/python3", "-I", "-B", APP + "/webapp/server.py"]
MAX_REPLY = 2 * 1024 * 1024


class WorkspaceError(Exception):
    pass


async def docker(*args, data=None, optional=False, timeout=30):
    try:
        child = await asyncio.create_subprocess_exec(
            DOCKER, *args, stdin=asyncio.subprocess.PIPE if data is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL
        )
    except OSError as exc:
        raise WorkspaceError("工作区服务不可用，请联系管理员") from exc
    try:
        async with asyncio.timeout(timeout):
            if data is not None:
                child.stdin.write(data)
                child.stdin.close()
            buf = bytearray()
            while block := await child.stdout.read(65536):
                buf.extend(block)
                if len(buf) > MAX_REPLY:
                    raise WorkspaceError("工作区返回数据过大")
            code = await child.wait()
    except TimeoutError as exc:
        raise WorkspaceError("工作区操作超时") from exc
    finally:
        if child.returncode is None:
            child.kill()
            await child.wait()
    if code:
        if optional:
            return None
        logging.warning("Workspace operation %s exited with code %d", args[0], code)
        raise WorkspaceError("工作区操作失败，请检查 Docker 服务及磁盘空间")
    return buf.decode(errors="replace").strip()


def gpu_options():
    """Expose the host's compute devices and matching driver libraries read-only."""
    gpus = sorted(d for d in Path("/dev").glob("nvidia[0-9]*") if re.fullmatch(r"nvidia[0-9]+", d.name))
    if not gpus:
        raise WorkspaceError("主机没有可用的 NVIDIA GPU，请检查驱动")
    opts = []
    for device in [*gpus, Path("/dev/nvidiactl"), Path("/dev/nvidia-uvm")]:
        if not device.is_char_device():
            raise WorkspaceError(f"缺少计算设备 {device}")
        opts.append(f"--device={device}:rw")
    libs = Path("/usr/lib/x86_64-linux-gnu")
    for path in [Path("/usr/bin/nvidia-smi"), Path("/usr/local/cuda-12.4"),
                 libs / "libcuda.so.1", libs / "libcuda.so",
                 libs / "libnvidia-ml.so.1", libs / "libnvidia-ptxjitcompiler.so.1",
                 libs / "libnvidia-nvvm.so.4", libs / "libnvidia-gpucomp.so.1"]:
        if not path.exists():
            raise WorkspaceError(f"缺少 CUDA 或驱动文件 {path}")
        opts.extend(("--mount", f"type=bind,src={path.resolve()},dst={path},readonly"))
    return opts


class Workspaces:
    def __init__(self, key, state, runtime, workspace_key):
        self.workspace_key = workspace_key
        self.network = "twb-" + key
        self.root = Path(os.environ.get("WB_WORKSPACE_ROOT", state / "workspaces")).resolve()
        self.runtime = Path(runtime).resolve()
        self.lock = asyncio.Lock()

    def name(self, uid):
        if type(uid) is not int or not 1 < uid < 100000000:
            raise WorkspaceError("工作区编号无效")
        return f"{self.network}-u{uid}"

    async def ensure(self, user):
        uid = user["id"]
        name = self.name(uid)
        owner_key = self.workspace_key(uid)
        async with self.lock:
            if not (self.runtime / "webapp/server.py").is_file():
                raise WorkspaceError("工作区运行文件尚未安装")
            status = await docker("container", "inspect", "-f",
                                  '{{index .Config.Labels "twb.owner"}}:{{.State.Running}}', name, optional=True)
            if status is None:
                await self.create(user, owner_key)
            elif status == owner_key + ":false":
                await docker("start", name)
            elif status != owner_key + ":true":
                raise WorkspaceError("已有同名容器，无法分配工作区")
            await docker("exec", name, *WORKER, "ready")

    async def create(self, user, owner_key):
        uid, login = user["id"], user["username"]
        if not re.fullmatch(r"[a-z][a-z0-9_-]{2,23}", login):
            raise WorkspaceError("用户名无效")
        name = self.name(uid)
        if (os.getuid(), os.getgid()) != (1000, 1000):
            raise WorkspaceError("请使用主机上的 phl 账号启动工作台")
        home = "/home/phl"
        gpu = gpu_options()
        if await docker("network", "inspect", self.network, optional=True) is None:
            await docker("network", "create", "--driver=bridge",
                         "--opt=com.docker.network.bridge.enable_icc=false", self.network)
        # The parent and ownership records stay outside the container. Numeric
        # account IDs are never recycled, including after deletion and re-signup.
        self.root.mkdir(mode=0o700, parents=True, exist_ok=True)
        records = self.root / ".owners"
        records.mkdir(mode=0o700, exist_ok=True)
        folder = self.root / f"{login}-{uid}"
        marker = records / folder.name
        if not marker.exists():
            if folder.exists() or folder.is_symlink():
                raise WorkspaceError("同名工作目录已存在，不能自动分配")
            with marker.open("x") as stream:
                stream.write(owner_key)
        if marker.read_text() != owner_key or folder.is_symlink():
            raise WorkspaceError("工作目录归属不符")
        folder.mkdir(mode=0o700, exist_ok=True)
        if folder.stat().st_uid != os.getuid():
            raise WorkspaceError("工作目录必须归 phl 所有")
        # /dev/shm is sparse. Avoid the small default limiting ML data loaders.
        ram = os.sysconf("SC_PHYS_PAGES") * os.sysconf("SC_PAGE_SIZE")
        await docker(
            "run", "-d", "--pull=never", "--name", name, "--label", "twb.owner=" + owner_key,
            "--hostname", "workspace", "--network", self.network, "--init",
            "--user", "1000:1000", "--cap-drop=ALL", "--security-opt=no-new-privileges",
            "--read-only", "--log-driver=none", "--pids-limit=-1", f"--shm-size={ram}",
            "--tmpfs", "/tmp:rw,nosuid,nodev,mode=1777", *gpu,
            "--mount", f"type=bind,src={self.runtime},dst={APP},readonly",
            "--mount", f"type=bind,src={folder},dst={home}",
            "-w", home, "-e", "HOME=" + home, "-e", "USER=phl", "-e", "LOGNAME=phl",
            "-e", "SHELL=/bin/bash", "-e", "WB_TMUX=system", "-e", "WB_WORKER=1",
            IMAGE, "sleep", "infinity"
        )

    async def stop(self, uid, remove=False):
        name = self.name(uid)
        async with self.lock:
            owner = await docker("ps", "-a", "--filter", "name=^/" + name + "$",
                                 "--format", '{{.Label "twb.owner"}}')
            if owner == self.workspace_key(uid):
                await docker("stop", "-t", "3", name)
                if remove:
                    await docker("rm", name)  # Leave the phl-owned directory untouched.
            elif owner:
                raise WorkspaceError("工作区归属不符，已取消操作")

    def execute(self, uid, action, *args):
        return [DOCKER, "exec", "-i", self.name(uid), *WORKER, action, *args]

    async def request(self, uid, payload):
        try:
            result = await docker(*self.execute(uid, "rpc")[1:], data=json.dumps(payload).encode(),
                                  timeout=40)
            reply = json.loads(result)
            if not isinstance(reply, dict):
                raise ValueError
            return reply
        except (WorkspaceError, ValueError) as exc:
            raise WorkspaceError("独立工作区未响应，请重新登录或联系管理员") from exc
