# tmux 工作台迁移包 v1

此包用于在一台 Linux 机器上运行浏览器工作台。Web 管理员拥有启动服务的 Linux 账号的终端权限。请用自己的普通账号解压，放在其私有目录内。

## 下载安装包

请从 [v1.0.0 发布页](https://github.com/fei4440273/tmux-workbench/releases/tag/v1.0.0) 的 Assets 下载部署包及其同名 `.sha256` 文件。此仓库为私有仓库，请先登录有访问权限的 GitHub 账号。

| 部署包 | 内容 |
| --- | --- |
| `tmux-workbench-linux-x86_64.tar.gz` | Web 管理端、tmux、SuperARIS、Herdr、ARIS 资源和命令行客户端 |
| `tmux-lite-linux-x86_64.tar.gz` | 仅 tmux 终端和运行配置，解压后运行 `./tmux-lite/workbench` |

Git 仓库包含可编辑的前后端代码、启动脚本、配置和校验值。完整运行库、大型客户端和 ARIS 资源保存在 Release 的部署包中。直接克隆或下载 GitHub 自动生成的 Source code 会缺少这些组件。

如已登录 GitHub CLI，也可以在目标机空目录里运行

```bash
gh release download v1.0.0 --repo fei4440273/tmux-workbench --pattern 'tmux-workbench-linux-x86_64.tar.gz*'
```

## 快速部署

建议 Ubuntu 24.04 x86_64。需要 Bash、coreutils、Python 3.11 或更高版本和常用的 UTF-8 终端环境，建议安装 Git。请预留约 2 GB 空间。已带网页、Python Web 依赖、终端组件和工作台程序，安装脚本无需下载依赖。运行模型客户端仍需网络和独立登录。

在目标机上进入保存两个下载文件的目录，确认解压位置未被占用，然后执行

```bash
sha256sum -c tmux-workbench-linux-x86_64.tar.gz.sha256
tar -xzf tmux-workbench-linux-x86_64.tar.gz
cd tmux-workbench
./deploy.sh
```

脚本会校验文件，检查程序版本和 ARIS 资源，启动 Web 后台服务。首次创建的 `admin` 密码仅在目标机终端显示一次。请保存并在登录后改密，新密码至少 12 位。

服务默认监听目标机 `127.0.0.1:47474`。在自己的电脑上另开终端，替换下面的登录名和机器地址，保持 SSH 连接

```bash
ssh -N -L 47474:127.0.0.1:47474 用户名@新机器地址
```

浏览器打开 <http://127.0.0.1:47474/>，可新建、搜索、断开、重连、删除会话。删除会话将终止其中的任务。若电脑上 47474 已被占用，可把命令中第一个端口改为 57474，并在浏览器使用 57474。目标机端口可通过 `WB_PORT=48484 ./deploy.sh` 更改，隧道远端端口也需匹配。

## 功能与范围

- 使用提供的站点返回的 tmux 和 SuperARIS 前端文件，保留中文界面。原始文件校验值见 `integration/frontend.sha256`。服务端使用随包提供的单机兼容实现 `webapp/server.py`，启动时隐藏注册与用户管理，登录页提示单机模式。
- 管理端绑定一个本地 Linux 账号，支持一个管理员。没有原站后端、账号数据库、多用户审批或跨机器分配。新实例不需要连接原网站。账号、令牌、SSH 密钥、模型登录态、项目文件、历史记录和运行中的进程均未从旧机器复制。
- 普通终端开启鼠标，保留 100000 行历史。内置 tmux 3.4 和辅助库需要 glibc 2.38 以上，内置版不可用时尝试系统 tmux。可用 `WB_TMUX=system ./deploy.sh` 强制使用已安装的 tmux。再次启动时保留同样的选项。
- `/superaris` 使用单独的 tmux 实例，包含 Herdr 0.9.5、SuperARIS、ARIS 资源、Codex、Claude Code、AGY 和 rg。项目向导来自运行节点。建议先登录要使用的客户端，例如 `./workbench run codex login`，再从网页进入 ARIS 研究工作台。用独立项目目录进行研究，避免选择整个家目录。
- 默认从家目录选择项目。可在首次启动时用 `WB_ROOT="$HOME/projects" ./deploy.sh` 指向现有目录。此选项只设置起始目录和向导的项目范围。终端仍具备本机账号权限。一个 ARIS 实例同时绑定一个项目。独立终端视图提供三个独立 Shell，原生视图由 Herdr 管理角色。
- 进度和用量依赖当前项目的本地记录。文件预览限当前项目内常见文本文件，最多 250 个文件，每个预览前 64 KiB，跳过隐藏目录、符号链接和家目录根。ARIS 页面内停止工作台会关闭对应终端和 Herdr，保留项目文件。
- 系统组件许可在 `licenses/`，工作台的 LICENSE、NOTICE 和资源随程序保留。各模型客户端沿用各自的使用条件。

## 管理

| 命令 | 用途 |
| --- | --- |
| `./web status` | 查看 Web 地址、进程和状态目录 |
| `./web stop` | 停止网页服务，保留 tmux 进程 |
| `./web start` | 再次启动，重新登录即可 |
| `./web stop && ./web reset && ./web start` | 遗忘密码时重新生成 |
| `./workbench status` | 查看本包普通终端实例 |
| `./workbench shell` | 从 SSH 打开普通终端，按 Ctrl+b 再按 d 分离 |
| `./workbench tmux list-sessions` | 列出普通终端会话 |
| `./workbench tmux attach -t 会话名` | 从 SSH 接入网页中的会话 |
| `./workbench` | 在 SSH 终端使用独立的 SuperARIS 向导 |

运行时状态保存在 `~/.local/state/tmux-web/` 下，也遵循 `XDG_STATE_HOME`。各实例按解压路径区分，运行过程中不要挪动目录。Web 会话 12 小时后过期。重启 Web 会清除登录会话。操作系统重启会结束运行中的进程。请保存原始压缩包供后续分发。

## 可选的用户级 systemd 服务

默认假设安装目录为 `~/tmux-workbench`。首次运行过 `./deploy.sh` 后，可在包目录执行下列命令改用 systemd 管理 Web。若已自定义目录、端口或环境，请先相应修改用户目录中的 unit。

```bash
./web stop
mkdir -p ~/.config/systemd/user
cp -n integration/tmux-workbench.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now tmux-workbench.service
systemctl --user status tmux-workbench.service
```

此后用 `systemctl --user stop tmux-workbench.service` 停止 Web。能否在用户退出后或机器开机时继续运行取决于目标机的用户服务设置。管理员若已有 HTTPS 反向代理，可将其指向回环端口，保留 Host、Origin 和 WebSocket 升级头，并设置 `WB_ORIGIN=https://实际域名`。提供外部访问前请自行核对域名、证书和授权范围。默认部署不对公网监听。
