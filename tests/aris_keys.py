"""Run real wizard prompts through a private tmux socket. No clients or services."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time

BASE = Path(__file__).resolve().parents[1]
PROBE = '''
from superaris import wizard, ui
import termios, sys
ui.set_language(sys.argv[1])
before = termios.tcgetattr(0) if sys.stdin.isatty() else None
question = ui.tr("研究模式")
answers = []
for _ in range(3):
    try:
        answers.append(wizard.choose(question, ["one", "two", "three"]))
    except wizard.Back:
        answers.append("back")
    except wizard.Cancelled:
        answers.append("cancel")
assert answers == [2, "back", "cancel"], answers
assert before is None or before == termios.tcgetattr(0)
assert wizard.ask("first") == "abcd"
assert wizard.ask("second") == "second entry"
assert wizard.ask("last") == "abcd"
print("KEYS_PASS", flush=True)
input()
'''


def exercise(folder, lang):
    env = dict(HOME=str(folder), PATH='/usr/bin:/bin', LANG='C.UTF-8', TERM='xterm-256color',
               PYTHONPATH=str(BASE / 'host-v1/python'), PYTHONDONTWRITEBYTECODE="1",
               SHELL='/bin/bash', TMUX_TMPDIR=str(folder))
    program = [sys.executable, "-B", "-c", PROBE, lang]
    plain = subprocess.run(program, input='2\nb\nq\nabcd\nsecond entry\nabcd\n\n', text=True,
                           cwd=folder, env=env, capture_output=True, timeout=5, check=True)
    assert "KEYS_PASS" in plain.stdout
    mux = ["tmux", "-S", str(folder / 'private.sock'), "-f", str(BASE / "integration/tmux-web.conf")]

    def run(*args, check=True):
        return subprocess.run([*mux, *args], cwd=folder, env=env, text=True,
                              capture_output=True, check=check, timeout=5).stdout.rstrip()

    def expect(ending, *keys):
        if keys:
            run("send-keys", "-t", "probe", *keys)
        for _ in range(150):
            seen = run("capture-pane", "-t", "probe", "-p", check=False)
            if seen.endswith(ending):
                return
            time.sleep(.02)
        raise AssertionError((ending, seen))

    prompt = '研究模式 [{}]：' if lang == 'zh' else 'Research mode [{}]:'
    colon = '：' if lang == 'zh' else ':'
    try:
        run("new-session", "-d", "-x", "100", "-y", "40", "-s", "probe", *program)
        expect(prompt.format(1))
        expect(prompt.format(3), "Up")
        expect(prompt.format(1), "Down")
        expect(prompt.format(2), "Down")
        expect(prompt.format(1), "Enter")
        expect("first" + colon, "b", "Enter", "q", "Enter")
        expect("abcd", "ac", "Left", "b", "Right", "d")
        expect("second" + colon, "Enter")
        expect("last" + colon, "second entry", "Enter")
        expect("second entry", "Up")
        expect("abcd", "Up")
        expect("second entry", "Down")
        expect("KEYS_PASS", "Up", "Enter")
        assert not (folder / ".python_history").exists()
    finally:
        run("kill-server", check=False)


if __name__ == "__main__":
    for language in ("zh", "en"):
        with tempfile.TemporaryDirectory(prefix="aris-key-") as tmp:
            exercise(Path(tmp), language)
    print("Wizard menus, arrow editing, history, non-TTY fallbacks and terminal restoration passed")
