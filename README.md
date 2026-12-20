# tmux 工作台 V2.2

此包用于在一台 Linux 机器上运行浏览器工作台。Web 管理员拥有启动服务的 Linux 账号的终端权限。请用自己的普通账号解压，放在其私有目录内。

## V2.2 新增功能

- 「记住用户名」只在本地保存用户名。勾选「记住密码」并用密码登录后，工作台会信任此浏览器 30 天，期间回到登录页点击「登录」即可进入。工作台使用可撤销的设备凭证，不保存明文密码。
- 「仅退出」保留设备信任。「退出并忘记此设备」或在登录页取消勾选「记住密码」会撤销信任。修改密码、管理员强制退出或停用账号会撤销该账号的全部设备信任。公共设备上请勿勾选。
- 主工作台左下角和 SuperARIS 右上角的「主题」可切换薄荷深夜、深海蓝、暮光紫、暖纸白。两个页面与终端同步变色，当前浏览器按工作台账号保留选择。
- 点击终端输出中可识别的文件路径，或在主终端上方点击「文档」。SuperARIS 的「成果文件」旁也有文件夹按钮。可以浏览目录、粘贴路径、刷新预览或下载。主终端以当前窗格所在目录为准，SuperARIS 以当前项目为准，仅支持这些目录及其子目录中的非隐藏普通文件。不能通过符号链接打开文件。
- 可读格式包括 Markdown、CSV、文本、PDF、常见图片和静态 HTML。HTML 预览不执行脚本或加载外部资源。DOCX、XLSX、PPTX 可下载后打开。单文件上限 32 MiB，文本预览上限 1 MiB。

## 主要功能

- 普通终端和 ARIS 终端内右键操作交给终端处理。搜索框等网页区域保留浏览器菜单。
- 停止当前工作台后，在「最近项目」中点击「删除」并确认。协作工作台的旧记录备份在项目的 `.aris/workbench-deleted-*` 目录，保留代码与成果。仅用终端打开过的项目可以从最近列表移除。
- 管理员可以审批网页账号。普通用户通过独立容器共享计算资源。
- 在 ARIS 中打开最近项目，使用中文协作向导，或并排运行三个终端。可在侧栏查看 Markdown、CSV 和 TSV 研究成果。
- 按住 Shift 拖动可在当前窗格选取多行文字，按 Ctrl + Shift + C 复制。向导中用方向键选择，按回车确认。

## 下载安装包

请从 [v2.2.0 发布页](https://github.com/fei4440273/tmux-workbench/releases/tag/v2.2.0) 的 Assets 下载部署包及其同名 `.sha256` 文件。

| 部署包 | 内容 |
| --- | --- |
| `tmux-workbench-linux-x86_64.tar.gz` | Web 管理端、tmux、SuperARIS、Herdr、ARIS 资源和命令行客户端 |
| `tmux-lite-linux-x86_64.tar.gz` | 仅 tmux 终端和运行配置，解压后运行 `./tmux-lite/workbench` |

Git 仓库包含可编辑的前后端代码、启动脚本、配置和校验值。完整运行库、大型客户端和 ARIS 资源保存在 Release 的部署包中。直接克隆或下载 GitHub 自动生成的 Source code 会缺少这些组件。

如已登录 GitHub CLI，也可以在目标机空目录里运行

```bash
gh release download v2.2.0 --repo fei4440273/tmux-workbench --pattern 'tmux-workbench-linux-x86_64.tar.gz*'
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

- 默认提供管理员登录、Web 终端和 ARIS 研究工作台。当前界面的文件校验值见 `integration/frontend.sha256`。
- 终端右上角的滑杆按钮可调整字号和滚轮速度。每 100 像素的滚轮输入在慢速、标准、快速下分别对应 1、3、5 行，浏览器会保留偏好。普通 shell 中向上滚动查看历史，向下滚动到底部或在 tmux 复制模式中按 q 回到实时输出。支持鼠标的应用可自行处理滚轮。
- 通过右上角的展开按钮进入专注模式，按 Esc 还原。断开保留任务。删除操作位于更多菜单内，确认后对应任务会终止。
- 启用[多用户工作区](integration/runtime/README.md)后可使用注册和管理员审核。新用户在登录页点击「申请注册」，通过管理员审核后即可登录。管理员通过侧栏「用户管理」审核账号、重置密码或强制退出。管理员继续使用宿主机环境，普通用户统一使用 phl 身份，各自的容器和文件目录独立，共享本机 CPU、内存和 NVIDIA GPU。详见 `integration/runtime/README.md`。
- 普通终端开启鼠标，保留 100000 行历史。内置 tmux 3.4 和辅助库需要 glibc 2.38 以上，内置版不可用时尝试系统 tmux。可用 `WB_TMUX=system ./deploy.sh` 强制使用已安装的 tmux。再次启动时保留同样的选项。
- 研究工作台使用单独的 tmux 实例。每个网页账号同一时间可以打开一个项目。默认从家目录选择项目，可在部署时用 `WB_ROOT` 指定起始目录。此设置只限制项目选择范围，终端仍能使用所在工作区的账号权限。
- 系统组件许可在 `licenses/`，工作台的 LICENSE、NOTICE 和资源随程序保留。各模型客户端沿用各自的使用条件。

## 使用 ARIS 研究工作台

1. 进入 `/superaris`，浏览或新建项目子目录。也可在最近使用的 10 个目录中选择。以 `~` 开头的路径从工作区根目录解析。
2. 选择「SuperARIS 协作」进入中文向导，按提示配置角色与客户端。模型客户端需要单独登录。选择「并排终端」可以直接在项目目录中打开主控、实验、写作三个独立 Shell，手动执行命令。独立 Shell 不会自动启动模型。
3. 拖动分隔线调整空间，双击终端标题栏放大或还原。窄屏通过角色标签切换。右上角设置可调整字号、滚轮速度或还原布局。按 Ctrl + Shift + K 搜索文件和操作。终端以外也支持 Ctrl + K。
4. 点击侧栏成果文件打开只读预览，支持基础 Markdown 排版与 CSV、TSV 表格。按回车查找下一处，Shift + 回车返回上一处。文件列表最多展示 250 个常见文本文件，每个文件预览前 64 KiB，跳过隐藏路径和符号链接。表格默认首行为表头，截断或无法识别时显示原文。
5. 「协作进度」与「角色用量」取自项目已有记录。用量显示近 24 小时的本地观测。切换视图会保留已连接的终端。返回 tmux 或关闭页面可保留工作台。「停止」会结束当前 ARIS 工作台及其终端任务，保留项目文件和普通 tmux 会话。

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
