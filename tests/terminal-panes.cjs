// Run: node tests/terminal-panes.cjs (Node 20+, playwright-core, Chrome, tmux, Python 3.11+)
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { chromium } = require('playwright-core');

async function freePort() {
  const listener = net.createServer();
  await new Promise((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(0, '127.0.0.1', resolve);
  });
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  return String(port);
}

async function exercise(page, origin, password, root) {
  const errors = [], sockets = [];
  page.context().setDefaultTimeout(8000);
  page.on('pageerror', e => errors.push(e.message));
  page.on('websocket', ws => {
    if (new URL(ws.url()).pathname === '/terminal') sockets.push(ws);
  });
  await page.context().route(/^https?:/, route => new URL(route.request().url()).origin === origin
    ? route.continue() : route.abort());
  await page.goto(origin);
  await page.fill('#username', 'admin');
  await page.fill('#password', password);
  await page.click('#auth-submit');
  await page.click('#new-session');
  await page.fill('#session-name', 'document-test');
  await page.click('#create-form button[type=submit]');
  await page.waitForFunction(() => terminal?.modes.mouseTrackingMode !== 'none' && socket?.readyState === WebSocket.OPEN);


  await page.click('#split-button');
  await page.fill('#split-new','分析窗口');
  await page.click('#split-open');
  await page.waitForFunction(() => WBPanes.active()?.term.modes.mouseTrackingMode !== 'none' && WBPanes.active()?.ws.readyState === WebSocket.OPEN);
  assert.equal(await page.getAttribute('#terminal-panel','data-split'),'cols');
  const box = await page.locator('#split-resize').boundingBox();
  await page.mouse.move(box.x+4,box.y+50);
  await page.mouse.down();
  await page.mouse.move(box.x+85,box.y+50,{steps:5});
  await page.mouse.up();
  assert(Number(await page.getAttribute('#split-resize','aria-valuenow')) > 50);
  await page.click('#split-switch');
  assert.equal(await page.getAttribute('#terminal-panel','data-split'),'rows');
  assert.equal(sockets.length,2);
  assert(sockets.every(s => !s.isClosed()));
  await page.click('#split-terminal .xterm-screen');
  await page.evaluate(() => {
    terminal.input('echo 2222-primary > main.txt && cat main.txt\r', true);
    WBPanes.active().term.input('printf "Alpha\\nBeta\\nAlpha\\n" > side.txt && cat side.txt\r', true);
  });
  await page.waitForFunction(() => document.getElementById('split-terminal').textContent.includes('Beta'));
  await page.waitForFunction(() => document.getElementById('terminal').textContent.includes('2222-primary'));
  await page.click('#suite-button');
  await page.click('#wb-history');
  await page.waitForFunction(() => document.getElementById('history-log').textContent.includes('Beta'));
  await page.fill('#history-query','alpha');
  await page.waitForSelector('#history-log mark');
  const first = await page.textContent('#history-hits');
  await page.press('#history-query','Enter');
  assert.notEqual(await page.textContent('#history-hits'),first);
  await page.selectOption('#history-session',{label:'document-test'});
  await page.waitForFunction(() => document.getElementById('history-log').textContent.includes('2222-primary'));
  await page.click('#history-close');
  assert.equal(fs.readFileSync(path.join(root,'main.txt'),'utf8').trim(),'2222-primary');
  assert.equal(fs.readFileSync(path.join(root,'side.txt'),'utf8').trim(),'Alpha\nBeta\nAlpha');
  await page.click('#split-close');
  assert(!sockets[0].isClosed());
  const state = await (await page.request.get(origin+'/api/sessions?target=local')).json();
  assert.equal(state.sessions.length,2);
  console.log('Split creation, resizing, independent I/O, history navigation and safe close passed');

  await page.evaluate(()=>terminal.input('sleep 2.35\r',true));
  await page.waitForFunction(() => document.getElementById('suite-button').dataset.unread === 'true');
  await page.click('#suite-button');
  await page.click('[data-tab="alerts"]');
  await page.locator('#wb-log').filter({hasText:'document-test · 任务已完成'}).waitFor();
  console.log('Real tmux command completion notification passed');
  await page.keyboard.press('Escape');
  await page.setViewportSize({width:360,height:720});
  await page.click('#more-button');
  await page.click('#split-mobile');
  await page.click('#split-open');
  await page.waitForSelector('#split-terminal .xterm-screen');
  assert.equal(await page.getAttribute('#terminal-panel','data-split'),'rows');
  assert(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.click('#split-close');
  await page.setViewportSize({width:1280,height:720});
  const project=path.join(root,'project');
  fs.mkdirSync(project);
  const {csrf} = await (await page.request.get(origin+'/api/me')).json();
  const launch = await page.request.post(origin+'/api/aris/start',{data:{mode:'shell',path:project},headers:{Origin:origin,'X-CSRF-Token':csrf}});
  assert(launch.ok());
  await page.goto(origin+'/superaris');
  await page.waitForFunction(() => clients.get('writer')?.term.modes.mouseTrackingMode !== 'none' && clients.get('writer')?.ws.readyState === WebSocket.OPEN);
  await page.evaluate(() => clients.get('writer').term.input('echo aris-writer-output\r',true));
  await page.waitForFunction(() => document.getElementById('term-writer').textContent.includes('aris-writer-output'));
  await page.click('#suite-button');
  await page.click('#wb-history');
  await page.selectOption('#history-session','writer');
  await page.fill('#history-query','aris-writer-output');
  await page.waitForSelector('#history-log mark');
  await page.click('#history-close');
  assert.deepEqual(errors,[]);
  console.log('Narrow screen split and ARIS role history passed');
}
async function main() {
  const root = fs.mkdtempSync('/tmp/terminal-panes-');
  const app = path.join(root, 'app');
  const key = createHash('sha256').update(app).digest('hex').slice(0, 16);
  const python = process.env.PYTHON || 'python3';
  const env = {
    HOME: path.join(root, 'home'), WB_ROOT: path.join(root, 'home', 'projects'),
    XDG_STATE_HOME: path.join(root, 'state'), TMPDIR: root, TMUX_TMPDIR: root,
    WB_TMUX: 'system', PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', SHELL: '/bin/bash',
  };
  let server, browser;
  try {
    for (const entry of ['webapp', 'bin', 'config', 'integration', 'host-v1/python']) {
      fs.cpSync(path.join(__dirname, '..', entry), path.join(app, entry), { recursive:true });
    }
    fs.mkdirSync(env.WB_ROOT, { recursive:true });
    env.WB_PORT = await freePort();
    const args = ['-I', '-B', 'webapp/server.py'];
    const init = execFileSync(python, [...args, 'init'], { cwd:app, env, encoding:'utf8' });
    const password = init.match(/初始密码\s+(\S+)/)?.[1];
    assert(password, 'Expected a new admin in temporary state');
    server = spawn(python, [...args, 'serve'], { cwd:app, env, stdio:['ignore', 'ignore', 'inherit'] });
    const pidfile = path.join(env.XDG_STATE_HOME, 'tmux-web', key, 'server.json');
    for (let i = 0; i < 120 && server.exitCode === null && !fs.existsSync(pidfile); i++) await sleep(50);
    assert.equal(JSON.parse(fs.readFileSync(pidfile, 'utf8')).pid, server.pid);
    browser = await chromium.launch({
      executablePath:process.env.CHROME || '/usr/bin/google-chrome', env,
      args:['--no-proxy-server', '--disable-background-networking'],
    });
    const context = await browser.newContext();
    await exercise(await context.newPage(), 'http://127.0.0.1:' + env.WB_PORT, password, env.WB_ROOT);
  } finally {
    await browser?.close();
    if (server && server.exitCode === null && !server.signalCode) {
      server.kill();
      for (let i = 0; i < 50 && server.exitCode === null && !server.signalCode; i++) await sleep(50);
      if (server.exitCode === null && !server.signalCode) server.kill('SIGKILL');
    }
    for (const group of ['tmuxx-aris-', 'workbench-']) {
      spawnSync('tmux', ['-L', group + key, 'kill-server'], { env, stdio:'ignore', timeout:3000 });
    }
    fs.rmSync(root, { recursive:true, force:true, maxRetries:3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
