// Run: node tests/workbench-documents.cjs (Node 20+, playwright-core, Chrome, tmux, Python 3.11+)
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

async function chooseTheme(page, theme) {
  await page.click('#theme-button');
  await page.click('#theme-dialog [data-theme-choice="' + theme + '"]');
  await page.waitForSelector('html[data-theme="' + theme + '"]');
  await page.keyboard.press('Escape');
  await page.waitForSelector('#theme-dialog', { state:'hidden' });
}

async function checkThemes(page) {
  const dark = ['mint', 'ocean', 'dusk', 'forest', 'amber', 'graphite'];
  const light = ['glacier', 'rose', 'sage', 'lilac', 'apricot', 'paper'];
  const dialog = page.locator('#theme-dialog');
  await page.click('#theme-button');
  const choices = await dialog.locator('[data-theme-choice]').evaluateAll(cards => cards.map(c => c.dataset.themeChoice));
  assert.deepEqual(choices.sort(), [...dark, ...light].sort());
  for (const key of [...dark, ...light]) {
    await dialog.locator('[data-theme-choice="' + key + '"]').click();
    const active = await page.evaluate(() => {
      const root = document.documentElement;
      const css = getComputedStyle(root);
      const { background, foreground, cursor } = terminal.options.theme;
      const selected = document.querySelectorAll('#theme-dialog [data-theme-choice][aria-pressed=true]');
      return {
        theme:root.dataset.theme, scheme:css.colorScheme,
        selected:Array.from(selected, card => card.dataset.themeChoice),
        palette:[background, foreground, cursor],
        expected:['--terminal', '--ink', '--mint'].map(name => css.getPropertyValue(name).trim()),
      };
    });
    assert.equal(active.theme, key);
    assert.deepEqual(active.selected, [key]);
    assert.equal(active.scheme, light.includes(key) ? 'light' : 'dark', key);
    assert.deepEqual(active.palette, active.expected, key);
  }
  await page.keyboard.press('Escape');
  await dialog.waitFor({ state:'hidden' });
}

async function checkResume(page, root) {
  const result=await page.evaluate(async path=>{
    const bytes=new Uint8Array(11*1024*1024+3);
    bytes.fill(61);
    const file=new File([bytes],'result.bin',{lastModified:222222});
    const meta={session:selected.id,csrf,path,file,relative:'foo/子目录'};
    const Base=window.WebSocket;
    let ws;
    window.WebSocket=class extends Base { constructor(url){ super(url); if (url.pathname==='/upload') ws=this; }};
    let stopped=false;
    try {await WorkbenchUpload.send({...meta,onProgress(n){if(n>3*1024*1024 && !stopped){ stopped=true; ws.close(); }}});} catch {}
    window.WebSocket=Base;
    await new Promise(r=>setTimeout(r,500));
    let first;
    await WorkbenchUpload.send({...meta,onProgress(n){if(first===undefined) first=n;}});
    return {first,stopped};
  },root);
  assert(result.stopped && result.first>0,JSON.stringify(result));
  assert.deepEqual(fs.readFileSync(path.join(root,'foo','子目录','result.bin')),Buffer.alloc(11*1024*1024+3,61));
  console.log('Resumed uploaded bytes verified',result.first);
}

async function checkUploads(page, project) {
  const folder = path.join(project, '本地 数据');
  fs.mkdirSync(folder);
  await page.click('#documents-button');
  await page.click('[data-filename="本地 数据"]');
  await page.waitForSelector('#document-upload');
  assert.equal(await page.inputValue('#document-path'), folder);
  await page.fill('#document-path', project);
  assert(await page.isDisabled('#document-upload'), 'An unconfirmed path must not accept uploads');
  await page.fill('#document-path', folder);
  const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.click('#document-upload')]);
  assert(chooser.isMultiple());
  const payload = Buffer.alloc(1024 * 1024 + 17, Buffer.from([0, 13, 255, 10, 42]));
  await chooser.setFiles([
    { name:'模型 01.bin', mimeType:'application/octet-stream', buffer:payload },
    { name:'空白.txt', mimeType:'text/plain', buffer:Buffer.alloc(0) },
  ]);
  await page.waitForSelector('[data-filename="模型 01.bin"]');
  await page.waitForSelector('[data-filename="空白.txt"]');
  assert.deepEqual(fs.readFileSync(path.join(folder, '模型 01.bin')), payload);
  assert.equal(fs.statSync(path.join(folder, '空白.txt')).size, 0);

  await page.setInputFiles('#document-files', {
    name:'模型 01.bin', mimeType:'application/octet-stream', buffer:Buffer.from('replacement'),
  });
  await page.locator('#document-upload-status').filter({ hasText:'失败' }).waitFor();
  assert.deepEqual(fs.readFileSync(path.join(folder, '模型 01.bin')), payload);
  await page.click('#document-close');
  console.log('Multi-file upload to a subdirectory, binary content, empty files and duplicate protection passed');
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

  const before = await page.evaluate(() => terminal.options.theme.background);
  await checkThemes(page);
  assert.notEqual(await page.evaluate(() => terminal.options.theme.background), before);
  assert.equal(sockets.length, 1);
  assert(!sockets[0].isClosed(), 'Theme switch disconnected tmux');

  // Generate the report using the visible session so the preview follows the real pane directory.
  const project = path.join(root, '实验 01');
  fs.mkdirSync(project);
  await page.evaluate(() => terminal.input("cd '实验 01' && printf '# 结果\\n\\nscore = 42\\n' > 报告.md && echo 报告.md\r", true));
  const output = page.locator('#terminal .xterm-rows > div').filter({ hasText:/^报告\.md$/ });
  await output.waitFor();
  await page.reload();
  await page.waitForSelector('#terminal .xterm-screen');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'paper');
  console.log('Live theme switching, terminal continuity and reload passed');

  fs.writeFileSync(path.join(root, '..', 'outside.txt'), 'private');
  fs.symlinkSync(path.join(root, '..', 'outside.txt'), path.join(project, 'link.txt'));
  fs.writeFileSync(path.join(project, '.hidden.txt'), 'private');
  fs.writeFileSync(path.join(project, 'report.html'),
    '<h1>实验结果</h1><script>document.querySelector("h1").textContent = "script ran"</script>');
  fs.writeFileSync(path.join(project, 'chart.png'), Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'));
  const { csrf } = await (await page.request.get(origin + '/api/me')).json();
  const session = await page.evaluate(() => selected.id);
  const post = (route, data, withToken = true) => page.request.post(origin + '/api/' + route, {
    data, headers: { Origin:origin, ...(withToken ? { 'X-CSRF-Token':csrf } : {}) },
  });
  assert.equal((await post('documents', { session, path:'报告.md' })).status(), 200);
  assert.equal((await post('documents', { session, path:'报告.md' }, false)).status(), 403);
  for (const name of ['missing.txt', '../../outside.txt', path.join(root, '..', 'outside.txt'), '.hidden.txt', 'link.txt']) {
    const result = await post('documents', { session, path:name });
    assert([400, 403, 404].includes(result.status()), 'Unexpected status ' + result.status() + ' for ' + name);
  }
  console.log('Session, CSRF and document path checks passed');

  const multi = { session, path:'results.log' };
  const log = path.join(project, multi.path);
  fs.writeFileSync(log, 'x'.repeat(1024 * 1024) + 'tail');
  const head = await (await post('documents', multi)).json();
  const next = { ...multi, offset:Buffer.from(head.data, 'base64').length, revision:head.revision };
  const tail = await (await post('documents', next)).json();
  assert.equal(Buffer.from(tail.data, 'base64').toString(), 'tail');
  fs.appendFileSync(log, ' changed');
  assert.equal((await post('documents', next)).status(), 409);
  console.log('Multiple chunks and rejection of stale reads passed');

  const dialog = page.locator('#documents-dialog');
  const view = dialog.locator('#document-view');
  await output.waitFor();
  const row = await output.boundingBox();
  await page.mouse.click(row.x + 6, row.y + row.height / 2);
  await view.filter({ hasText:'score = 42' }).waitFor();
  await page.click('#document-close');
  await page.click('#documents-button');
  await dialog.locator('[data-filename="报告.md"]').click();
  await view.filter({ hasText:'score = 42' }).waitFor();
  await page.setViewportSize({ width:320, height:720 });
  assert(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth && el.clientWidth <= innerWidth));
  await page.setViewportSize({ width:1280, height:720 });
  const [file] = await Promise.all([page.waitForEvent('download'), page.click('#document-download')]);
  assert.equal(file.suggestedFilename(), '报告.md');
  assert.deepEqual(fs.readFileSync(await file.path()), fs.readFileSync(path.join(project, '报告.md')));
  await page.click('#document-back');
  await dialog.locator('[data-filename="报告.md"]').waitFor();
  assert.equal(await dialog.locator('[data-filename=".hidden.txt"],[data-filename="link.txt"]').count(), 0);
  await page.fill('#document-path', path.join(project, 'chart.png'));
  await page.press('#document-path', 'Enter');
  await view.locator('img').waitFor();
  await page.waitForFunction(() => document.querySelector('#document-view img')?.naturalWidth === 1);
  await page.fill('#document-path', 'report.html');
  await page.press('#document-path', 'Enter');
  await view.locator('iframe[sandbox=""]').waitFor();
  assert.equal(await view.frameLocator('iframe').locator('h1').textContent(), '实验结果');
  await page.click('#document-source');
  await view.locator('pre').filter({ hasText:'<script>' }).waitFor();
  await page.click('#document-close');
  await dialog.waitFor({ state:'hidden' });
  console.log('CLI link, Markdown, byte-exact download, image preview and static HTML passed');
  await checkUploads(page, project);
  await checkResume(page, project);

  const launch = await post('aris/start', { mode:'shell', path:project });
  assert(launch.ok(), 'Could not start the temporary ARIS project');
  const aris = await page.context().newPage();
  aris.on('pageerror', e => errors.push(e.message));
  await aris.goto(origin + '/superaris');
  await aris.waitForSelector('#term-main .xterm-screen');
  assert.equal(await aris.getAttribute('html', 'data-theme'), 'paper');
  await chooseTheme(page, 'rose');
  await aris.waitForSelector('html[data-theme="rose"]');
  assert(await aris.evaluate(() => {
    const background = getComputedStyle(document.documentElement).getPropertyValue('--terminal').trim();
    return clients.size > 0 && [...clients.values()].every(c => c.term.options.theme.background === background);
  }));
  await aris.click('#files [data-path="chart.png"]');
  await aris.waitForFunction(() => document.querySelector('#document-view img')?.naturalWidth === 1);
  await aris.click('#document-close');
  await aris.click('#documents-button');
  await aris.waitForSelector('[data-filename="报告.md"]');
  await aris.locator('#document-view').evaluate(view => {
    const dataTransfer = new DataTransfer();
    dataTransfer.items.add(new File(['# 研究笔记'], '本地记录.md', { type:'text/markdown' }));
    for (const type of ['dragenter', 'dragover', 'drop']) {
      view.dispatchEvent(new DragEvent(type, { dataTransfer, bubbles:true, cancelable:true }));
    }
  });
  await aris.waitForSelector('[data-filename="本地记录.md"]');
  assert.equal(fs.readFileSync(path.join(project, '本地记录.md'), 'utf8'), '# 研究笔记');
  await aris.click('#document-close');
  await aris.waitForSelector('#files [data-path="本地记录.md"]');
  console.log('SuperARIS file drop and automatic project list refresh passed');
  await chooseTheme(aris, 'ocean');
  await page.waitForSelector('html[data-theme="ocean"]');
  await aris.close();
  await page.reload();
  await page.waitForSelector('#workspace');
  assert.equal(await page.getAttribute('html', 'data-theme'), 'ocean');
  assert.deepEqual(errors, []);
  console.log('Shared theme and SuperARIS image preview passed');
}

async function main() {
  const root = fs.mkdtempSync('/tmp/workbench-documents-');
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
