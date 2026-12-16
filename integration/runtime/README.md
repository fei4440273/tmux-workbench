# 普通用户工作区

注册和审批只管理网页账号。工作台不会按网页用户名创建 Linux 账户。管理员直接使用宿主机的 phl 环境。每个普通用户都有单独的 Docker 容器，使用同一个非特权身份 phl，UID 和 GID 均为 1000，不继承宿主机的附属组或模型登录信息。

## 文件与会话

普通用户进入终端后，家目录统一显示为 `/home/phl`。宿主机只将该账号自己的目录挂载到这里，路径为 `$WB_WORKSPACE_ROOT/<网页用户名>-<用户编号>/`。例如编号为 2 的 alice 对应 `$WB_WORKSPACE_ROOT/alice-2/`，其余工作区不可见。请把需要长期保留的代码、虚拟环境和数据放在家目录中。管理员可以从本机查看工作区文件。

tmux 会话和未保存的历史由 tmux 服务进程维护。关闭网页、断开连接或强制退出时，后台任务继续运行。禁用账号会停止该容器，删除会话会终止会话内的任务，重启机器会结束运行中的会话。删除账号后独立目录保留，重新注册同名账号会使用新编号。请一并备份工作台状态目录、工作区及其隐藏的 .owners 目录。

管理员在宿主机执行以下命令查看或连接普通终端会话。可将最后一行的会话名替换为实际名称。

```bash
cd "$HOME/tmux-workbench"
./workbench status
./workbench tmux list-panes -a -F '#{session_name}  #{pane_current_path}  #{pane_current_command}'
./workbench tmux attach -t my-session
```

## 计算资源

工作台不设置每人 CPU、内存或显存配额。所有工作区共享本机 CPU、内存和 NVIDIA GPU，任务之间会竞争资源。容器以只读方式挂载本机 CUDA 12.4 工具包和驱动库，并使用 GPU 计算设备。每个用户在自己的目录安装 Python 依赖，宿主机上的 Conda 环境和其他私人文件不会自动共享。

在普通用户终端查看设备、执行小型 CUDA 运算并创建 Python 环境可用以下命令。

```bash
whoami
nproc
nvidia-smi
python3 /opt/workbench/integration/runtime/gpu-check.py
python3 -m venv ~/.venv
source ~/.venv/bin/activate
```

## 重新部署

多用户功能需要 Docker 和配置匹配的宿主机。创建工作区镜像时，在本目录中依次执行以下命令。Dockerfile.phl 将基础镜像内置的 UID 1000 统一改名为 phl。运行中的容器不会因重建镜像而自动替换。

```bash
docker build --pull=false -t tmux-workbench-runtime:local .
docker build --pull=false -f Dockerfile.phl -t tmux-workbench-runtime:phl .
```

首次安装时从完整工作台目录准备只读程序，脚本拒绝覆盖已有目录。

```bash
install -d -m 700 "$HOME/access" "$HOME/workspaces"
./integration/runtime/prepare.sh "$HOME/access/workspace-runtime"
```

网页主服务由 phl 运行。它需要使用 Docker，并设置以下环境变量。容器内不挂载 Docker 接口。

```ini
Environment=WB_MULTIUSER=1
Environment=WB_WORKER_ROOT=/home/phl/access/workspace-runtime
Environment=WB_WORKSPACE_ROOT=/home/phl/workspaces
```

服务端协议更新时，同步更新只读程序目录的 webapp Python 文件。更换 NVIDIA 驱动或 CUDA 版本时检查库路径及设备映射，先保存任务再重建需要更新的工作区容器。
