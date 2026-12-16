"""Run the native wizard in the project authorized for this terminal."""
from dataclasses import replace
import os
from pathlib import Path
import subprocess
import sys
from uuid import UUID

from superaris import wizard
from superaris.client import Herdr, HerdrError, _error_body, verify_owner
from superaris.cli import main
from superaris.runtime import binding, save_binding
from superaris.state import directory, launch_lock


def resume_role(client, project, workspace, record):
    try:
        return verify_owner(client, record, project)
    except HerdrError:
        pass

    native = record.get("native_session_id")
    if not record.get("created") or not isinstance(native, str):
        return None
    try:
        if str(UUID(native)) != native:
            return None
    except ValueError:
        return None
    pane_id = record["pane_id"]
    kind = record["harness"]
    candidate = {**record, "pid": None, "native_session_id": None}
    try:
        live = verify_owner(client, candidate, project)
    except HerdrError as error:
        if _error_body(error).get("code") != "agent_not_found":
            return None
    else:
        return live if live["native_session_id"] == native else None

    commands = {
        "codex": ["resume", "--cd", str(project), native],
        "claude": ["--resume", native],
        "agy": ["--conversation", native],
    }
    if kind not in commands or not record.get("name") or not workspace:
        return None
    pane = client.json("pane", "get", pane_id)["pane"]
    if (pane.get("pane_id") != pane_id or pane.get("workspace_id") != workspace
            or pane.get("cwd") != str(project) or pane.get("agent_session")):
        # Herdr restores its own saved session references when the UI attaches.
        return None
    info = client.json("pane", "process-info", "--pane", pane_id)["process_info"]
    processes = info.get("foreground_processes", [])
    if (not info.get("shell_pid") or [p.get("pid") for p in processes] != [info["shell_pid"]]
            or processes[0].get("cwd") != str(project)):
        return None
    if any((agent.get("agent_session") or {}).get("value") == native
           for agent in client.snapshot().get("agents", [])):
        return None
    try:
        client.json("agent", "start", record["name"], "--kind", kind, "--pane", pane_id,
                    "--timeout", "10000", "--", *commands[kind], timeout=13)
    except HerdrError:
        # A timeout or native approval may leave the requested process alive.
        pass
    live = verify_owner(client, candidate, project)
    return live if live["native_session_id"] == native else None


def resume_workbench(client, project, roles):
    pending = []
    with launch_lock(project):
        current = binding(project)
        if (current.get("session") != client.session or current.get("project") != str(project)
                or current.get("host", "herdr") != "herdr"):
            raise ValueError("原工作台的项目或 Herdr 会话已变更，请重新选择。")
        client.ensure(directory(project) / "server.log", install=False)
        for role, record in current.get("roles", {}).items():
            if role not in roles:
                continue
            try:
                live = resume_role(client, project, current.get("workspace_id"), record)
            except HerdrError:
                live = None
            if live is None:
                pending.append(role)
            elif live != record:
                current["roles"][role] = live
                save_binding(project, current)
    return pending


def main_web():
    root = Path(os.environ["TMUXX_PROJECT_ROOT"])
    session = os.environ["TMUXX_WORKBENCH_SESSION"]
    state = Path(os.environ["TMUXX_WORKBENCH_STATE"])
    web_project = None
    if sys.argv[1:] == ["--selected"]:
        web_project = Path(state.read_text(encoding="utf-8"))
        if (web_project != Path.cwd().resolve() or web_project == root
                or not web_project.is_relative_to(root)):
            raise SystemExit("工作目录已变化，请重新选择项目。")
    launched = False
    choose = wizard.run
    launch = wizard.launch

    def scoped_wizard(*args, **kwargs):
        def reject(message):
            print(message)
            raise wizard.Cancelled()

        selection = choose(*args, web_project=web_project, **kwargs)
        if selection is None:
            return None
        arguments = list(selection.arguments)
        project = Path(arguments[1]).resolve()
        if (project == root or not project.is_relative_to(root)
                or any(p.startswith(".") or not p.isprintable() for p in project.relative_to(root).parts)
                or (web_project and project != web_project)):
            reject("请选择当前工作区内的独立项目目录。")
        if "--host" in arguments and arguments[arguments.index("--host") + 1] != "herdr":
            reject("网页版只能打开 Herdr。")
        existing = binding(project)
        if existing and (existing.get("session") != session or existing.get("host", "herdr") != "herdr"
                         or existing.get("project", str(project)) != str(project)):
            reject("此项目已绑定到另一个 Herdr 会话，请在独立终端操作原会话。")
        if state.is_file() and state.read_text(encoding="utf-8") != str(project):
            reject("请先停止当前工作台，再切换项目。")
        arguments[arguments.index("--session") + 1] = session
        state.parent.mkdir(parents=True, exist_ok=True)
        state.write_text(str(project), encoding="utf-8")
        return replace(selection, arguments=arguments)


    def scoped_launch(plan, args):
        nonlocal launched
        launched = True
        if args.wizard_resume_existing:
            project = Path(plan["project"])
            roles = {"main", *(item["role"] for item in plan["roles"] if item["active"])}
            pending = resume_workbench(Herdr(session, args.herdr_bin), project, roles)
            if pending:
                from superaris.ui import role_label
                labels = " / ".join(role_label(role, lang=args.ui_language) for role in pending)
                if args.ui_language == "zh":
                    print(f"正在打开原工作台。请在原窗格确认或恢复以下角色的会话：{labels}", flush=True)
                else:
                    print(f"Opening the existing workbench. Resume or verify these roles in their original panes: {labels}", flush=True)
                return None
        return launch(plan, args)

    wizard.run = scoped_wizard
    wizard.launch = scoped_launch
    result = main([])
    if result == 0 and launched:
        result = subprocess.call(["herdr", "--session", session])
    if result:
        input("启动未完成。按回车退出此面板。")
    raise SystemExit(result)


if __name__ == "__main__":
    main_web()
