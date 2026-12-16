// Run with Node 20+, playwright-core, Chrome, tmux and Python 3.11+.
// node tests/aris-selection.cjs [--screenshots DIR] [--source DIR] [--python EXE]
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const net = require('node:net');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { parseArgs } = require('node:util');
const { chromium } = require('playwright-core');

const { values } = parseArgs({ options: {
  screenshots: { type: 'string' }, source: { type: 'string' }, python: { type: 'string' },
} });
const source = path.resolve(values.source || path.join(__dirname, '..'));
const python = values.python || process.env.PYTHON || 'python3';
const chrome = process.env.CHROME || '/usr/bin/google-chrome';
const desktop = { width: 1440, height: 900 };
const runtime = path.resolve(process.env.WB_RUNTIME || path.join(__dirname, '../../tmux-workbench'));
const herdr = process.env.HERDR_BIN || path.join(runtime, 'host-v1/bin/herdr');

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = server.address().port;
  await new Promise(resolve => server.close(resolve));
  return port;
}

async function until(test, description) {
  const deadline = Date.now() + 12000;
  while (!(await test())) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for ' + description);
    await sleep(50);
  }
}

// Locate cells by their text in the real painted terminal, independent of Herdr's sidebar width.
async function point(page, marker, end) {
  return page.evaluate(({marker, end}) => {
    const term = clients.get('superaris').term;
    const rect = term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const buffer = term.buffer.active;
    for (let y = 0; y < term.rows; y++) {
      const row = buffer.getLine(buffer.viewportY + y);
      const i = row?.translateToString().indexOf(marker) ?? -1;
      if (i < 0) continue;
      let col = 0;
      const offset = i + (end ? marker.length : 0);
      while (col < term.cols && (row.translateToString(false, 0, col).length < offset
        || row.getCell(col)?.getWidth() === 0)) col++;
      return { x: rect.left + (col + (end ? -.2 : .2)) * rect.width / term.cols,
        y: rect.top + (y + .5) * rect.height / term.rows };
    }
    throw new Error('Missing marker ' + marker);
  }, {marker, end});
}

async function exercise(page, url, password, pane) {
  const errors = [], inputs = [];
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  page.on('websocket', ws => {
    if (new URL(ws.url()).pathname === '/aris-terminal') ws.on('framesent', ({payload}) => {
      const msg = JSON.parse(String(payload));
      if (msg.type === 'input') inputs.push(msg.data);
    });
  });
  await page.context().grantPermissions(['clipboard-read','clipboard-write'], {origin: url});
  await page.goto(url);
  await page.fill('#username', 'admin');
  await page.fill('#password', password);
  await page.click('#auth-submit');
  await page.waitForSelector('#workspace');
  await page.goto(url + '/superaris');
  const screen = page.locator('#term-superaris .xterm-rows');
  await screen.waitFor();
  const left = pane('list').panes[0].pane_id;
  const right = pane('split', left, '--direction', 'right', '--focus').pane.pane_id;
  const down = pane('split', right, '--direction', 'down', '--focus').pane.pane_id;
  for (const [id, name] of [[left,'LEFT'],[right,'RIGHT'],[down,'DOWN']]) {
    pane('run', id, 'clear; for i in {1..7}; do echo ' + name + '-line-$i; done');
    await screen.filter({hasText: name + '-line-7'}).waitFor();
  }
  if (values.screenshots) {
    fs.mkdirSync(values.screenshots, {recursive:true});
    await page.screenshot({path:path.join(values.screenshots,'herdr-selection.png')});
  }
  async function copy(from, to, expected) {
    const a = await point(page, from, false);
    const b = await point(page, to, true);
    await page.evaluate(() => navigator.clipboard.writeText('UNSET'));
    await page.mouse.move(a.x,a.y);
    await page.keyboard.down('Shift');
    const start = inputs.length;
    await page.mouse.down();
    await page.mouse.move(b.x,b.y,{steps:12});
    await page.mouse.up();
    await page.keyboard.up('Shift');
    await page.keyboard.press('Control+Shift+c');
    await page.waitForFunction(async () => (await navigator.clipboard.readText()) !== 'UNSET', null, {timeout:2000});
    const text = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(text, expected, 'Unexpected text from ' + from + ' to ' + to);
    // SGR 35 is a normal buttonless hover sent before the drag. Its frame can arrive late.
    const actions = inputs.slice(start).filter(data => !/^\x1b\[<35;\d+;\d+M$/.test(data));
    assert.deepEqual(actions, [], 'Copy leaked input into Herdr');
  }
  await copy('LEFT-line-1','LEFT-line-3','LEFT-line-1\nLEFT-line-2\nLEFT-line-3');
  await copy('LEFT-line-2','RIGHT-line-4','LEFT-line-2\nLEFT-line-3\nLEFT-line-4');
  await copy('RIGHT-line-2','RIGHT-line-4','RIGHT-line-2\nRIGHT-line-3\nRIGHT-line-4');
  await copy('DOWN-line-2','DOWN-line-4','DOWN-line-2\nDOWN-line-3\nDOWN-line-4');
  pane('rename', left, '主控研究');
  pane('run', left, 'for i in {1..100}; do echo 结果记录-$i; done');
  await screen.filter({hasText:'结果记录-100'}).waitFor();
  if (values.screenshots) await page.screenshot({path:path.join(values.screenshots,'herdr-chinese.png')});
  await screen.filter({hasText:'主控研究'}).waitFor();
  await screen.filter({hasText:/[▕▐]/}).waitFor();
  await copy('结果记录-96','结果记录-99','结果记录-96\n结果记录-97\n结果记录-98\n结果记录-99');
  assert.deepEqual(errors, []);
  console.log('Herdr three-pane Shift-drag, cross-boundary selection and Ctrl+Shift+C passed');
}

async function main() {
  fs.accessSync(herdr, fs.constants.X_OK);
  const root = fs.mkdtempSync('/tmp/aris-pick-');
  const app = path.join(root, 'app');
  const key = createHash('sha256').update(app).digest('hex').slice(0, 16);
  const home = path.join(root, 'home');
  const projects = path.join(home, 'projects');
  const project = path.join(projects, '研究 01');
  const env = {
    XDG_CONFIG_HOME: path.join(root,'config'), XDG_RUNTIME_DIR: path.join(root,'run'),
    HERDR_CONFIG_PATH: path.join(app,'config/herdr.toml'),
    HOME: home, WB_ROOT: projects, XDG_STATE_HOME: path.join(root, 'state'),
    TMUX_TMPDIR: root, WB_TMUX: 'system', LANG: 'C.UTF-8', SHELL: '/bin/bash',
    TERM: 'xterm-256color', PATH: '/usr/local/bin:/usr/bin:/bin',
  };
  const group = 'tmuxx-aris-' + key;
  const options = { cwd: project, env, timeout: 5000, encoding:'utf8' };
  const pane = (...args) => JSON.parse(execFileSync(herdr, ['--session', group, 'pane', ...args], options) || '{}').result;
  let browser, server;
  try {
    for (const entry of ['webapp', 'bin', 'config', 'integration', 'host-v1/python']) {
      fs.cpSync(path.join(source, entry), path.join(app, entry), { recursive: true });
    }
    fs.mkdirSync(project, { recursive: true });
    fs.mkdirSync(env.XDG_RUNTIME_DIR, {mode: 0o700});
    env.WB_PORT = String(await freePort());
    const url = 'http://127.0.0.1:' + env.WB_PORT;
    const args = ['-I', '-B', 'webapp/server.py'];
    const init = execFileSync(python, [...args, 'init'], { cwd: app, env, encoding: 'utf8' });
    const password = init.match(/初始密码\s+(\S+)/)?.[1];
    assert(password, 'Expected a new admin in temporary state');
    server = spawn(python, [...args, 'serve'], { cwd: app, env, stdio: ['ignore', 'ignore', 'inherit'] });
    const pidfile = path.join(env.XDG_STATE_HOME, 'tmux-web', key, 'server.json');
    await until(() => {
      assert.equal(server.exitCode, null, 'Test server stopped');
      return fs.existsSync(pidfile) && JSON.parse(fs.readFileSync(pidfile, 'utf8')).pid === server.pid;
    }, 'isolated web server');
    fs.writeFileSync(path.join(path.dirname(pidfile), 'project'), project);
    execFileSync('tmux', ['-L',group,'-f',path.join(app,'integration/tmux-web.conf'),
      'new-session','-d','-s','superaris','-x','150','-y','42',herdr,'--session',group], options);
    browser = await chromium.launch({
      executablePath: chrome, env, args: ['--no-proxy-server', '--disable-background-networking'],
    });
    const page = await browser.newPage({ viewport: desktop });
    await exercise(page, url, password, pane);
  } finally {
    if (browser) await browser.close().catch(() => {});
    if (server && server.exitCode === null && !server.signalCode) {
      server.kill();
      for (let i = 0; i < 50 && server.exitCode === null && !server.signalCode; i++) await sleep(50);
      if (server.exitCode === null && !server.signalCode) server.kill('SIGKILL');
    }
    for (const group of ['tmuxx-aris-', 'workbench-']) {
      spawnSync('tmux', ['-L', group + key, 'kill-server'], { env, stdio: 'ignore', timeout: 3000 });
    }
    spawnSync(herdr, ['--session',group,'server','stop'], { ...options, stdio: 'ignore' });
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
