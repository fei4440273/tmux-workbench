// Node 20+, playwright-core, Chrome, tmux and Python 3.11+. Run: node tests/login-options.cjs
'use strict';

const assert = require('node:assert/strict');
const { execFileSync, spawn, spawnSync } = require('node:child_process');
const { createHash, randomBytes } = require('node:crypto');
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

async function exercise(origin, env, profile, password) {
  const rejected = randomBytes(18).toString('hex');
  const errors = [];
  let context, page;
  async function restart() {
    // Closing a persistent context exits Chrome. Keep only its temporary user-data directory.
    if (context) await context.close();
    context = await chromium.launchPersistentContext(profile, {
      executablePath: process.env.CHROME || '/usr/bin/google-chrome',
      env, serviceWorkers: 'block', args: ['--no-proxy-server', '--disable-background-networking'],
    });
    context.setDefaultTimeout(7000);
    await context.route('**/*', route =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    page = context.pages()[0];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await page.waitForSelector('#auth-form');
  }
  async function checkStorage() {
    const state = await context.storageState({ indexedDB: true });
    const contents = JSON.stringify([state, await page.evaluate(() => ({ ...sessionStorage }))]);
    assert(!contents.includes(password) && !contents.includes(rejected), 'A password reached browser storage');
  }
  async function checkDevice(trusted) {
    const response = await context.request.get(origin + '/api/device', { maxRedirects: 0 });
    assert.equal(response.status(), 200);
    const { device } = await response.json();
    if (trusted) {
      assert.equal(device?.username, 'admin');
      const remaining = device.expires - Date.now() / 1000;
      assert(Math.abs(remaining - 30 * 86400) < 120, 'Expected 30 days of device trust');
      const cookies = await context.cookies(origin + '/api/device');
      assert(cookies.some(c => c.httpOnly && c.sameSite === 'Strict' && Math.abs(c.expires - device.expires) < 5),
        'Missing persistent HttpOnly device cookie');
    } else {
      assert.equal(device, null);
    }
    await checkStorage();
  }
  async function checkForm(name, trusted) {
    await page.waitForSelector('#auth-form');
    await page.waitForFunction(([name, trusted]) => {
      const input = document.getElementById('password');
      return document.getElementById('username').value === name && input.required === !trusted;
    }, [name, trusted]);
    assert.equal((await page.inputValue('#password')).length, 0, 'The password field was prefilled');
    assert.equal(await page.isChecked('#remember-username'), Boolean(name));
    assert.equal(await page.isChecked('#remember-password'), trusted);
    await checkDevice(trusted);
  }
  async function login(secret, destination = '#workspace') {
    if (secret) {
      await page.fill('#password', secret);
      await page.check('#remember-password');
      assert(await page.isChecked('#remember-username'));
    } else {
      await checkForm('admin', true);
    }
    const [request] = await Promise.all([
      page.waitForRequest(r => r.method() === 'POST' && r.url() === origin + '/api/login'),
      page.click('#auth-submit'),
    ]);
    if (!secret) {
      const body = request.postDataJSON();
      assert(body.useDevice && !('password' in body), 'Device login must omit the password');
    }
    await page.waitForSelector(destination);
    assert.equal(await page.textContent(destination === '#workspace' ? '#account-name' : '#account'), 'admin');
    await checkDevice(true);
  }
  async function logout(keep, aris = false) {
    await page.click('#logout');
    await page.waitForSelector('#logout-dialog');
    await page.click(keep ? '#logout-keep' : '#logout-forget');
    if (aris) await page.click('#login a');
    await checkForm('admin', keep);
    assert.equal((await context.request.get(origin + '/api/me')).status(), 401);
  }
  try {
    await restart();
    await checkForm('', false);
    await page.setViewportSize({ width: 320, height: 640 });
    await page.fill('#username', 'admin');
    await page.check('#remember-password');
    assert(await page.isChecked('#remember-username'));
    assert(await page.evaluate(() => {
      const form = document.getElementById('auth-form');
      return document.documentElement.scrollWidth <= innerWidth && form.scrollWidth <= form.clientWidth + 1;
    }), 'Login options overflow at 320px');
    await page.uncheck('#remember-username');
    assert(!await page.isChecked('#remember-password'));
    await page.setViewportSize({ width: 1280, height: 800 });
    await login(password);
    await restart();
    await login();
    await logout(true);
    await login();
    await logout(false);
    await restart();
    await checkForm('admin', false);
    console.log('Browser restart, one-click login, keep device and forget device passed');

    // A legacy checkbox preference is not proof of authorization.
    await page.evaluate(() => localStorage.setItem('tmux-login-preferences',
      JSON.stringify({ username: 'admin', rememberPassword: true })));
    await page.reload();
    await checkForm('admin', false);
    await page.fill('#password', rejected);
    await page.check('#remember-password');
    await page.click('#auth-submit');
    await page.waitForSelector('#auth-error:not(:empty)');
    await checkDevice(false);
    await page.reload();
    await checkForm('admin', false);
    await login(password);
    await logout(true);
    // Another tab revokes trust while this login form is already open.
    const removal = await context.request.delete(origin + '/api/device', { headers:{ Origin:origin }, data:{} });
    assert.equal(removal.status(), 200);
    await page.click('#auth-submit');
    await page.waitForSelector('#auth-error:not(:empty)');
    await checkForm('admin', false);
    await login(password);
    await logout(true);
    await page.click('#auth-switch');
    await page.waitForSelector('#register-form');
    assert(!await page.isVisible('#remember-password') && !await page.isVisible('#remember-username'));
    await page.fill('#register-password', rejected);
    await page.fill('#confirm-password', rejected);
    await page.click('#back-to-login');
    await checkForm('admin', true);
    await page.fill('#username', 'another-user');
    assert(!await page.isChecked('#remember-password'), 'Device trust followed a different account');
    assert(await page.locator('#password').evaluate(el => el.required));
    await page.click('#auth-submit');
    assert(await page.isVisible('#auth-form'));
    await page.reload();
    await checkForm('admin', true);
    await Promise.all([
      page.waitForResponse(r => r.request().method() === 'DELETE' && r.url() === origin + '/api/device' && r.ok()),
      page.uncheck('#remember-password'),
    ]);
    await page.waitForFunction(() => document.getElementById('password').required);
    await checkDevice(false);
    await restart();
    await checkForm('admin', false);
    await login(password);
    await page.goto(origin + '/superaris');
    await page.waitForSelector('#choose-folder');
    await page.click('#logout');
    await page.waitForSelector('#logout-dialog');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#logout-dialog', { state: 'hidden' });
    assert.equal((await context.request.get(origin + '/api/me')).status(), 200);
    await logout(true, true);
    await login(null, '#choose-folder');
    await logout(false, true);
    console.log('SuperARIS cancel, keep device, one-click return and forget device passed');
    await page.uncheck('#remember-username');
    await page.reload();
    await checkForm('', false);
    assert.deepEqual(errors, []);
    console.log('Failed login, legacy preference, account changes, opt-out and storage checks passed');
  } finally {
    await context?.close();
  }
}

async function main() {
  const root = fs.mkdtempSync('/tmp/wb-login-');
  const app = path.join(root, 'app');
  const key = createHash('sha256').update(app).digest('hex').slice(0, 16);
  const python = process.env.PYTHON || 'python3';
  const env = {
    HOME: path.join(root, 'home'), WB_ROOT: path.join(root, 'home', 'projects'),
    XDG_STATE_HOME: path.join(root, 'state'), TMPDIR: root, TMUX_TMPDIR: root,
    WB_TMUX: 'system', PATH: '/usr/local/bin:/usr/bin:/bin', LANG: 'C.UTF-8', SHELL: '/bin/bash',
  };
  let server;
  try {
    for (const entry of ['webapp', 'bin', 'config', 'integration', 'host-v1/python']) {
      fs.cpSync(path.join(__dirname, '..', entry), path.join(app, entry), { recursive: true });
    }
    fs.mkdirSync(env.WB_ROOT, { recursive: true });
    env.WB_PORT = await freePort();
    const args = ['-I', '-B', 'webapp/server.py'];
    const init = execFileSync(python, [...args, 'init'], { cwd: app, env, encoding: 'utf8' });
    const password = init.match(/初始密码\s+(\S+)/)?.[1];
    assert(password, 'Expected a new admin in temporary state');
    server = spawn(python, [...args, 'serve'], { cwd: app, env, stdio: ['ignore', 'ignore', 'inherit'] });
    const pidfile = path.join(env.XDG_STATE_HOME, 'tmux-web', key, 'server.json');
    for (let i = 0; i < 120 && server.exitCode === null && !fs.existsSync(pidfile); i++) await sleep(50);
    assert.equal(JSON.parse(fs.readFileSync(pidfile, 'utf8')).pid, server.pid);
    await exercise('http://127.0.0.1:' + env.WB_PORT, env, path.join(root, 'profile'), password);
  } finally {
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
