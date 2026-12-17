// Run with Node 20+, playwright-core, Chrome, tmux and Python 3.11+.
// node tests/aris-browser.cjs [--screenshots DIR] [--source DIR] [--python EXE]
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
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
const mobile = { width: 390, height: 844 };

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

async function checkContextMenu(page, selector, blocked) {
  const target = page.locator(selector);
  await target.waitFor();
  // Capture before xterm can stop propagation, then inspect the event after dispatch.
  const observation = await page.evaluateHandle(() => {
    const result = {};
    window.addEventListener('contextmenu', event => { result.event = event; }, { capture: true, once: true });
    return result;
  });
  await target.click({ button: 'right' });
  const menu = await observation.evaluate(({ event }, selector) => event && ({
    target: !!event.target.closest(selector), button: event.button, prevented: event.defaultPrevented,
  }), selector);
  await observation.dispose();
  await page.keyboard.press('Escape'); // Dismiss any tmux menu in the active pane.
  assert.deepEqual(menu, { target: true, button: 2, prevented: blocked }, 'Context menu on ' + selector);
}

async function checkPaneSelections(page, marker, inputs) {
  const targets = { main: marker, engineer: 'engineer-' + marker, writer: 'writer-' + marker };
  const rows = {};
  for (const [role, text] of Object.entries(targets)) {
    const host = page.locator('#term-' + role);
    if (role !== 'main') {
      await host.locator('.xterm-screen').click();
      await page.keyboard.type('echo ' + text);
      await page.keyboard.press('Enter');
    }
    rows[role] = host.locator('.xterm-rows > div').filter({ hasText: new RegExp('^' + text + '$') }).last();
    await rows[role].waitFor();
  }

  // Switch by Shift-drag alone. A separate click would mask selection and focus bugs.
  const start = inputs.length;
  assert(start > 0, 'Expected to observe the terminal input used to print the test strings');
  for (const role of ['main', 'engineer', 'writer', 'main']) {
    const text = targets[role];
    const { x, y, cell } = await rows[role].evaluate((row, role) => {
      const { left, top, height } = row.getBoundingClientRect();
      const width = row.closest('.xterm-screen').getBoundingClientRect().width;
      return { x: left, y: top + height / 2, cell: width / clients.get(role).term.cols };
    }, role);
    await page.mouse.move(x + cell / 4, y);
    await page.keyboard.down('Shift');
    await page.mouse.down({ button: 'left' });
    await page.mouse.move(x + (text.length - 0.25) * cell, y, { steps: 8 });
    await page.mouse.up({ button: 'left' });
    await page.keyboard.up('Shift');
    const selected = await page.evaluate(() => Object.fromEntries([...clients]
      .filter(([, client]) => client.term.hasSelection())
      .map(([role, client]) => [role, client.term.getSelection()])));
    assert.deepEqual(selected, { [role]: text }, 'Expected only ' + role + ' to retain a Shift-drag selection');
    assert.equal(await page.locator('#pane-' + role).getAttribute('data-active'), 'true',
      'Shift-drag did not activate ' + role);
    await page.keyboard.press('Control+Shift+c');
    await until(async () => await page.evaluate(() => navigator.clipboard.readText()) === text,
      'clipboard to contain the selection from ' + role);
    assert.deepEqual(inputs.slice(start), [], 'Shift-drag or copy sent input to a terminal');
  }
  console.log('Shift-drag and copy across all three terminal panes passed');
}

async function exercise(page, url, password, project, key) {
  const errors = [];
  const layoutErrors = [];
  const socketCounts = new Map();
  const inputs = [];
  const ready = new Set();
  page.setDefaultTimeout(12000);
  page.on('pageerror', error => {
    errors.push(error.message);
    console.error(error);
  });
  page.on('websocket', ws => {
    const endpoint = new URL(ws.url());
    if (endpoint.pathname !== '/aris-terminal') return;
    const role = endpoint.searchParams.get('role');
    socketCounts.set(role, (socketCounts.get(role) || 0) + 1);
    ws.on('framesent', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === 'input') inputs.push({ role, data: message.data });
    });
    ws.on('framereceived', ({ payload }) => {
      const message = JSON.parse(String(payload));
      if (message.type === 'output' && message.data.includes('\x1b[?100')) ready.add(role);
    });
  });

  async function capture(name) {
    if (values.screenshots) fs.mkdirSync(values.screenshots, { recursive: true });
    for (const [device, size] of [['desktop', desktop], ['mobile', mobile]]) {
      await page.setViewportSize(size);
      await page.evaluate(async () => {
        await document.fonts.ready;
        await new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done)));
      });
      if (values.screenshots) await page.screenshot({ path: path.join(values.screenshots, device + '-' + name + '.png'),
        animations: 'disabled' });
      const overflow = await page.evaluate(() => {
        const containers = document.querySelectorAll('html,body,#app,#launch,#desk,#content,#workspace,dialog[open]');
        const errors = Array.from(containers).filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
          .map(el => [el.id || el.tagName, el.scrollWidth, el.clientWidth]);
        // The xterm buffer can contain the right prompt even with its rows clipped.
        for (const host of document.querySelectorAll('.pane > .terminal')) {
          const last = host.querySelector('.xterm-rows > :last-child');
          if (!last || !host.clientHeight) continue;
          const bounds = host.getBoundingClientRect(), row = last.getBoundingClientRect();
          if (row.bottom > bounds.bottom + 1) errors.push([host.id, 'last row clipped', row.bottom - bounds.bottom]);
        }
        return errors;
      });
      if (overflow.length) layoutErrors.push({ device, name, overflow });
    }
    await page.setViewportSize(desktop);
  }

  async function startProject(mode, directory) {
    await page.click('#folder-accept');
    await page.click('[data-mode="' + mode + '"]');
    const [started] = await Promise.all([
      page.waitForResponse(r => new URL(r.url()).pathname === '/api/aris/start'),
      page.click('#action'),
    ]);
    const state = await started.json();
    assert(started.ok(), state.error);
    assert.equal(state.mode, mode);
    assert.equal(state.workspace.path, directory);
    assert.equal(state.running, true);
  }

  await page.context().grantPermissions(['clipboard-read', 'clipboard-write'], {origin: url});
  await page.goto(url);
  await page.fill('#username', 'admin');
  await page.fill('#password', password);
  await page.click('#auth-submit');
  await page.waitForSelector('#workspace');
  await page.goto(url + '/superaris');
  await page.waitForSelector('#choose-folder:enabled');
  await capture('launcher');
  await page.click('#choose-folder');
  const folder = page.locator('#folder-list .folder-item').filter({ hasText: path.basename(project) });
  await folder.waitFor();
  await capture('folders');
  await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/aris/directories' && r.ok()),
    folder.click(),
  ]);
  await startProject('shell', project);
  const screen = page.locator('#term-main .xterm-screen');
  await screen.waitFor();
  await until(() => ['main', 'engineer', 'writer'].every(role => ready.has(role)), 'three tmux terminals');
  const firstScreen = await screen.elementHandle();
  const before = new Map(socketCounts);
  const marker = 'result-' + randomBytes(6).toString('hex');
  const file = path.join(project, 'report.md');
  await screen.click();
  await page.keyboard.type("printf '%s\\n' '" + marker + "' > report.md");
  await page.keyboard.press('Enter');
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8').trim() === marker,
    'report.md in the selected project');
  await page.click('#refresh');
  const report = page.locator('#files .file-item').filter({ hasText: 'report.md' });
  await report.waitFor();
  // Check the actual xterm selection and ensure copy cannot interrupt a running task.
  await screen.click();
  await page.keyboard.type('echo ' + marker);
  await page.keyboard.press('Enter');
  await page.locator('#term-main .xterm-rows > div').filter({hasText: new RegExp('^' + marker + '$')}).first().waitFor();
  await checkPaneSelections(page, marker, inputs);
  await page.evaluate(value => navigator.clipboard.writeText(value), 'unchanged');
  await page.evaluate(marker => {
    const term = clients.get('main').term;
    const buf = term.buffer.active;
    for (let row = buf.baseY; row < buf.length; row++) {
      const line = buf.getLine(row);
      const col = line.translateToString(true) === marker ? 0 : -1;
      if (col !== -1) {
        term.select(col, row, marker.length);
        if (term.getSelection() === marker) break;
      }
    }
    window.sentKeys = [];
    window.watchKeys = term.onData(d => window.sentKeys.push(d));
  }, marker);
  assert.equal(await page.evaluate(() => clients.get('main').term.getSelection()), marker);
  await page.keyboard.press('Control+Shift+c');
  await page.waitForTimeout(150);
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), marker, 'Ctrl+Shift+C did not copy');
  await page.evaluate(() => clients.get('main').term.clearSelection());
  await page.keyboard.press('Control+Shift+c');
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), marker);
  assert.deepEqual(await page.evaluate(() => window.sentKeys), [], 'Copy leaked keystrokes into terminal');
  await page.keyboard.press('Control+c');
  assert.deepEqual(await page.evaluate(() => window.sentKeys), ['\x03']);
  await page.evaluate(() => window.watchKeys.dispose());
  await capture('terminals');
  await report.click();
  await page.locator('#preview-text').filter({ hasText: marker }).waitFor();
  await page.fill('#find-text', marker.toUpperCase());
  assert.deepEqual(await page.locator('#preview-text mark').allTextContents(), [marker]);
  assert.match(await page.textContent('#hits'), /^1\D/);
  await capture('preview');
  await page.fill('#find-text', 'does-not-exist');
  assert.equal(await page.locator('#preview-text mark').count(), 0);
  assert.equal((await page.textContent('#preview-text')).trim(), marker);
  await page.click('#close-preview');
  fs.writeFileSync(path.join(project, '实验记录.md'), '# 特征消融实验\n\n## 待办\n\n- 核对基线\n- 复现实验\n\n<img src=x onerror=alert(0)>');
  fs.writeFileSync(path.join(project, 'metrics.csv'), '模型,验证集,测试集\n"基线, A",0.812,0.793\n实验 B,0.834,0.816\n实验 C,0.852,0.836\n');
  await page.click('#refresh');
  await page.locator('#files button').filter({ hasText: '实验记录.md' }).click();
  await page.waitForSelector('#preview-text h1');
  assert.equal(await page.textContent('#preview-text h1'), '特征消融实验');
  assert.equal(await page.locator('#preview-text img').count(), 0);
  await page.click('#source');
  assert.match(await page.textContent('#preview-text'), /^# 特征消融实验/);
  await page.locator('#files button').filter({ hasText: 'metrics.csv' }).click();
  await page.waitForSelector('#preview-text tbody td');
  assert.equal(await page.locator('#preview-text tbody td').first().textContent(), '基线, A');
  await page.fill('#find-text', '实验');
  await page.keyboard.press('Enter');
  assert.equal(await page.textContent('#hits'), '2/2');
  await capture('table');
  await page.click('#close-preview');
  console.log('Three terminals, keyboard input, Markdown, CSV and preview searches passed');

  const zoom = page.locator('#pane-main .pane-zoom');
  const mainWidth = () => page.locator('#pane-main').evaluate(el => el.clientWidth);
  const splitWidth = await mainWidth();
  await zoom.click();
  await page.locator('#pane-engineer').waitFor({ state: 'hidden' });
  assert(await mainWidth() > splitWidth, 'Zoom did not expand the main pane');
  await zoom.click();
  await page.waitForSelector('#pane-engineer');
  assert.equal(await mainWidth(), splitWidth);
  await page.click('#hide-side');
  await page.locator('#side').waitFor({ state: 'hidden' });
  assert(await mainWidth() > splitWidth, 'Hiding the sidebar did not release space for the terminals');
  await page.click('#toggle-side');
  await page.waitForSelector('#side');
  assert.equal(await mainWidth(), splitWidth);
  await page.click('#settings-button');
  const fontSize = () => screen.evaluate(el => parseFloat(getComputedStyle(el.querySelector('.xterm-rows')).fontSize));
  const originalSize = await fontSize();
  await page.click('#larger');
  await until(async () => await fontSize() === originalSize + 1, 'terminal font change');
  assert.equal(parseInt(await page.textContent('#font-reset'), 10), originalSize + 1);
  await capture('settings');
  await page.click('#font-reset');
  await until(async () => await fontSize() === originalSize, 'default terminal font');
  await page.click('#settings .dismiss');
  console.log('Pane zoom, sidebar toggle and terminal font controls passed');

  await page.click('[data-view="board"]');
  await page.waitForSelector('#records');
  await capture('board');
  await page.click('[data-view="classic"]');
  await screen.waitFor();
  assert(await firstScreen.evaluate(el => el === document.querySelector('#term-main .xterm-screen')),
    'Main terminal was recreated while switching views');
  assert.deepEqual(socketCounts, before, 'A terminal socket was reopened while switching views');
  await page.waitForFunction(() => document.activeElement.closest('#term-main'));
  await page.keyboard.press('ArrowUp');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.type('echo resmed >> report.md');
  await page.keyboard.press('Home');
  for (let n = 0; n < 9; n++) await page.keyboard.press('ArrowRight');
  await page.keyboard.press('ArrowLeft');
  await page.keyboard.type('u');
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await until(() => fs.readFileSync(file, 'utf8').trim().endsWith('resumed'), 'input after returning to terminals');
  await page.keyboard.press('Control+Shift+k');
  await page.waitForSelector('#palette');
  await capture('palette');
  await page.keyboard.press('Escape');
  await page.locator('#palette').waitFor({ state: 'hidden' });
  await page.click('#command-button');
  await page.fill('#query', 'report.md');
  await page.locator('#results button').filter({ hasText: 'report.md' }).waitFor();
  assert.equal(await page.locator('#results button').count(), 1);
  await page.keyboard.press('Enter');
  await page.locator('#palette').waitFor({ state: 'hidden' });
  await page.locator('#preview-text').filter({ hasText: 'resumed' }).waitFor();
  assert.equal(await page.textContent('#preview-title'), 'report.md');
  await page.click('#close-preview');
  await checkContextMenu(page, '#file-search', false);
  for (const role of ['main', 'engineer', 'writer']) {
    await checkContextMenu(page, '#term-' + role + ' .xterm-screen', true);
  }
  console.log('Context menus in three terminal panes and the file search box passed');
  await page.click('#action');
  const [stopped] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/aris/stop'),
    page.click('#confirm [value="stop"]'),
  ]);
  assert(stopped.ok());
  assert.equal((await stopped.json()).running, false);
  await page.locator('#recent-list').filter({ hasText: path.basename(project) }).waitFor();
  await capture('recent');
  console.log('View continuity, command palette, stop confirmation and recent projects passed');

  const remove = page.locator('#recent-list .remove-workbench');
  await remove.click();
  await page.waitForSelector('#delete-workbench[open]');
  assert.equal(await page.textContent('#confirm-delete'), '移除记录');
  await page.click('#cancel-delete');
  const binding = path.join(project,'.aris/workbench/launch.json');
  fs.mkdirSync(path.dirname(binding),{recursive:true});
  fs.writeFileSync(binding, JSON.stringify({session:'tmuxx-aris-'+key,project,roles:{}}));
  await remove.click();
  await page.waitForSelector('#delete-workbench[open]');
  assert.equal(await page.textContent('#confirm-delete'), '删除工作台');
  assert.equal(await page.textContent('#delete-path'), project);
  await capture('deletion');
  await page.keyboard.press('Escape');
  assert(fs.existsSync(binding));
  await remove.click();
  await page.click('#confirm-delete');
  await remove.waitFor({state:'detached'});
  assert(!fs.existsSync(binding));
  assert(fs.existsSync(file));
  assert(fs.readdirSync(path.join(project,'.aris')).some(n=>n.startsWith('workbench-deleted-')));
  console.log('Workbench removal, cancellation, local backup and research file preservation passed');

  const next = path.join(path.dirname(project), '研究 02');
  await page.click('#new-project');
  await page.fill('#dir-name', path.basename(next));
  const [created] = await Promise.all([
    page.waitForResponse(r => new URL(r.url()).pathname === '/api/aris/directory'),
    page.click('#new-dir button'),
  ]);
  const folderState = await created.json();
  assert(created.ok(), folderState.error);
  assert.equal(folderState.path, next);
  assert(fs.statSync(next).isDirectory());
  await startProject('wizard', next);
  // Verify the first interactive prompt without selecting a model or starting an agent.
  const wizard = page.locator('#term-superaris .xterm-rows');
  await wizard.filter({ hasText: '研究模式' }).waitFor();
  await wizard.filter({ hasText: path.basename(next) }).waitFor();
  await page.click('#term-superaris .xterm-screen');
  for (const [key,n] of [['ArrowDown',2],['ArrowUp',1],['ArrowRight',2],['ArrowLeft',1]]) {
    await page.keyboard.press(key);
    await wizard.filter({hasText:'研究模式 ['+n+']'}).waitFor();
  }
  console.log('SuperARIS four-way menu navigation passed');
  await capture('wizard');
  // Invalid options produce scrollback while staying at the first local prompt.
  for (const size of [desktop, mobile]) {
    await page.setViewportSize(size);
    await page.click('#term-superaris .xterm-screen');
    await page.evaluate(() => clients.get('superaris').term.paste('invalid\r'.repeat(75)));
    const last = wizard.locator(':scope > :last-child');
    await last.filter({hasText:'研究模式'}).waitFor();
    await page.mouse.wheel(0, -500);
    const position = wizard.locator(':scope > :first-child').filter({hasText:/\[\d+\/\d+\]/});
    await position.waitFor();
    await page.mouse.wheel(0, 700);
    await position.waitFor({state:'hidden'});
    await last.filter({hasText:'研究模式'}).waitFor();
    const visible = await last.evaluate(row => {
      const box = row.getBoundingClientRect();
      return row.closest('.xterm-screen').contains(document.elementFromPoint(box.left + 5, box.bottom - 2));
    });
    assert(visible, 'SuperARIS prompt clipped after scrolling down at ' + size.width + 'px');
  }
  console.log('SuperARIS scrollback and last-line visibility passed');
  await page.setViewportSize(desktop);
  await checkContextMenu(page, '#term-superaris .xterm-screen', true);
  console.log('SuperARIS wizard context menu passed');
  assert.deepEqual(errors, [], 'Uncaught browser errors');
  assert.deepEqual(layoutErrors, [], 'Clipped or overflowing workspace');
  console.log('New directory, Chinese wizard prompt and desktop/mobile layouts passed');
}

async function main() {
  const root = fs.mkdtempSync('/tmp/aris-ui-');
  const app = path.join(root, 'app');
  const key = createHash('sha256').update(app).digest('hex').slice(0, 16);
  const home = path.join(root, 'home');
  const projects = path.join(home, 'projects');
  const project = path.join(projects, '研究 01');
  const env = {
    HOME: home, WB_ROOT: projects, XDG_STATE_HOME: path.join(root, 'state'),
    TMUX_TMPDIR: root, WB_TMUX: 'system', LANG: 'C.UTF-8', SHELL: '/bin/bash',
    TERM: 'xterm-256color', PATH: '/usr/local/bin:/usr/bin:/bin',
  };
  let browser, server;
  try {
    for (const entry of ['webapp', 'bin', 'config', 'integration', 'host-v1/python']) {
      fs.cpSync(path.join(source, entry), path.join(app, entry), { recursive: true });
    }
    fs.mkdirSync(project, { recursive: true });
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
    browser = await chromium.launch({
      executablePath: chrome, env, args: ['--no-proxy-server', '--disable-background-networking'],
    });
    const page = await browser.newPage({ viewport: desktop });
    await exercise(page, url, password, project, key);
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
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
