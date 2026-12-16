"""Isolated Chrome + tmux integration check.

Needs Python 3.11+, websocket-client, Chrome/Chromium and system tmux.
Run python3 tests/terminal_scroll.py with an optional source directory.
Use --baseline to measure the unmodified 1.0.0 scroll behavior.
"""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import time
import urllib.request
from contextlib import contextmanager

import websocket


def wait(check, label, timeout=8):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        if check():
            return
        time.sleep(0.04)
    raise AssertionError(f"Timed out waiting for {label}")


@contextmanager
def running(cmd, env):
    with subprocess.Popen(cmd, env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as process:
        try:
            yield
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()


class Page:
    def __init__(self, profile, options):
        port_file = profile / "DevToolsActivePort"
        wait(port_file.exists, "Chrome")
        port = port_file.read_text().splitlines()[0]
        local = urllib.request.build_opener(urllib.request.ProxyHandler({}))
        with local.open(f"http://127.0.0.1:{port}/json", timeout=4) as response:
            tab = next(t for t in json.load(response) if t["type"] == "page")
        self.socket = websocket.create_connection(tab["webSocketDebuggerUrl"], suppress_origin=True,
                                                  timeout=8, http_no_proxy=["127.0.0.1"])
        self.seq = 0
        self.screenshots = options.screenshots
        self.call("Emulation.setDeviceMetricsOverride", width=options.width, height=options.height,
                  deviceScaleFactor=1, mobile=False)

    def capture(self, name):
        if not self.screenshots:
            return
        self.screenshots.mkdir(exist_ok=True, parents=True)
        time.sleep(0.3)
        image = self.call("Page.captureScreenshot", format="png")
        (self.screenshots / (name + ".png")).write_bytes(base64.b64decode(image["data"]))
        print(f"{name} page overflow (px):", self.js(
            "[document.documentElement.scrollWidth-innerWidth,document.documentElement.scrollHeight-innerHeight]"))

    def call(self, method, **params):
        self.seq += 1
        self.socket.send(json.dumps(dict(id=self.seq, method=method, params=params)))
        while True:
            result = json.loads(self.socket.recv())
            if result.get("id") == self.seq:
                if "error" in result:
                    raise RuntimeError(result["error"]["message"])
                return result["result"]

    def js(self, expr):
        result = self.call("Runtime.evaluate", expression=expr, returnByValue=True)
        if "exceptionDetails" in result:
            raise RuntimeError(result["exceptionDetails"]["text"])
        return result["result"].get("value")

    def until(self, expr):
        wait(lambda: self.js(expr), expr)


def exercise(page, url, password, tmux, baseline):
    page.call("Page.navigate", url=url)
    page.until("document.readyState==='complete' && !!document.getElementById('username')")
    page.capture("login")
    page.js("document.getElementById('username').value='admin';"
            f"document.getElementById('password').value={json.dumps(password)};"
            "document.getElementById('auth-submit').click()")
    page.until("!document.getElementById('workspace').hidden && !document.getElementById('new-session').disabled")
    page.capture("empty")
    page.js("document.getElementById('new-session').click();"
            "document.getElementById('session-name').value='scrollcheck';"
            "document.getElementById('create-form').requestSubmit()")
    page.until("!!document.querySelector('#terminal .xterm-screen') && terminal.modes.mouseTrackingMode !== 'none'")
    page.js(r"""terminal.input("seq 1 300; printf 'WS_%s\\n' OK\r", true)""")
    page.until("Array.from({length:terminal.buffer.active.length},(_,i)=>"
               "terminal.buffer.active.getLine(i)?.translateToString(true)).some(line=>line.includes('WS_OK'))")
    if not baseline:
        page.js("document.getElementById('more-button').click()")
        page.until("document.getElementById('current-path').textContent.endsWith('/home')")
        page.js("document.getElementById('more-button').click()")
        print("Active pane directory displayed")
    page.capture("terminal")
    print("Chrome login, session creation and terminal input/output OK")
    x, y = page.js("(()=>{const b=document.querySelector('#terminal .xterm-screen').getBoundingClientRect();"
                   "return [b.left+b.width/2,b.top+b.height/2]})()")

    def position():
        # Allow the renderer, WebSocket and tmux to finish responding to each wheel tick.
        time.sleep(0.22)
        return int(tmux("display-message", "-p", "#{scroll_position}") or "0")

    def wheel(delta):
        page.call("Input.dispatchMouseEvent", type="mouseWheel", x=x, y=y, deltaX=0, deltaY=delta)
        return position()

    def burst(deltas):
        # Dispatch within the same frame so opposite deltas exercise queue cancellation.
        page.js(f"""for (const deltaY of {json.dumps(deltas)}) {{
            document.elementFromPoint({x}, {y}).dispatchEvent(new WheelEvent('wheel', {{
                bubbles:true, cancelable:true, clientX:{x}, clientY:{y}, deltaY
            }}));
        }}""")
        return position()

    positions = [wheel(delta) for delta in (-100, -100, -100, 100, 100, 100)]
    print("tmux scroll_position after 3 up and 3 down:", positions)
    if not baseline:
        fine = [burst([-1]*20), burst([-1]*40), burst([-1]*30 + [1]*40)]
        reverse = [wheel(-100), burst([-100, 100])]
        print("Small deltas and direction reversals:", fine, reverse)
        if fine != [0, 1, 0] or reverse != [3, 0]:
            raise AssertionError("Incorrect trackpad accumulation or direction change")
        for speed, step in (("slow", 1), ("fast", 5)):
            page.js(f"WorkbenchScroll.setSpeed('{speed}')")
            result = [wheel(-100), wheel(100)]
            print(speed, result)
            if result != [step, 0]:
                raise AssertionError(f"Incorrect wheel speed: {speed}")
        page.js("WorkbenchScroll.setSpeed('normal')")
    mode = tmux("display-message", "-p", "#{pane_in_mode}")
    page.js("document.getElementById('delete-button').click();"
            "document.getElementById('delete-form').requestSubmit()")
    page.until("document.getElementById('session-count').textContent === '0'")
    if page.screenshots:
        page.call("Page.navigate", url=url + "superaris")
        page.until("document.getElementById('app') && !document.getElementById('app').hidden")
        page.capture("aris")
        page.call("Page.navigate", url=url)
        page.until("document.getElementById('workspace') && !document.getElementById('workspace').hidden")
    page.js("document.getElementById('logout').click()")
    page.until("document.getElementById('workspace').hidden")
    print("Session removal and logout OK")
    expected = [0, 5, 10, 5, 0, 0] if baseline else [3, 6, 9, 6, 3, 0]
    if positions != expected or mode != "0":
        raise AssertionError(f"Expected {expected} and normal mode; got {positions}, pane_in_mode={mode}")


def check(options, root):
    app = root / "app"
    for folder in ("bin", "config", "webapp"):
        shutil.copytree(options.source / folder, app / folder)
    key = hashlib.sha256(os.fsencode(app)).hexdigest()[:16]
    profile, home = root / "chrome", root / "home"
    home.mkdir()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        port = sock.getsockname()[1]
    env = dict(HOME=str(home), TERM="xterm-256color", SHELL="/bin/bash", LANG="C.UTF-8",
               PATH="/usr/local/bin:/usr/bin:/bin", TMUX_TMPDIR=str(root),
               WB_TMUX="system", WB_PORT=str(port))
    server = [sys.executable, "-I", "-B", str(app / "webapp/server.py")]
    init = subprocess.check_output(server + ["init"], env=env, text=True)
    password = re.search(r"初始密码\s+(\S+)", init)[1]
    tmux_cmd = ["tmux", "-L", "workbench-" + key]

    def tmux(*args):
        return subprocess.check_output([*tmux_cmd, *args], env=env, text=True).strip()

    chrome = shutil.which("google-chrome") or shutil.which("chromium")
    if not chrome:
        raise RuntimeError("Chrome or Chromium required")
    browser = [chrome, "--headless", "--no-first-run", "--no-proxy-server",
               "--disable-background-networking", "--disable-extensions", "--window-size=1360,900",
               f"--user-data-dir={profile}", "--remote-debugging-port=0", "about:blank"]
    try:
        with running(server + ["serve"], env), running(browser, env):
            wait((home / ".local/state/tmux-web" / key / "server.json").exists, "web service")
            page = Page(profile, options)
            try:
                exercise(page, f"http://127.0.0.1:{port}/", password, tmux, options.baseline)
            finally:
                page.socket.close()
    finally:
        subprocess.run(tmux_cmd + ["kill-server"], env=env, stderr=subprocess.DEVNULL)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("source", type=Path, nargs="?", default=Path(__file__).resolve().parents[1])
    parser.add_argument("--baseline", action="store_true")
    parser.add_argument("--screenshots", type=Path)
    parser.add_argument("--width", type=int, default=1360)
    parser.add_argument("--height", type=int, default=900)
    args = parser.parse_args()
    with tempfile.TemporaryDirectory() as directory:
        check(args, Path(directory).resolve())
