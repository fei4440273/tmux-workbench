// Run with Node 20+, playwright-core and Chrome: node tests/login-options.cjs
'use strict';

const assert = require('node:assert/strict');
const { randomBytes } = require('node:crypto');
const path = require('node:path');
const { chromium } = require('playwright-core');

const origin = 'https://workbench.test';
const assets = path.join(__dirname, '..', 'webapp', 'static');
const password = () => randomBytes(18).toString('hex');
const accounts = { alice: password(), bob: password() };
const rejected = password();
const registration = password();

async function exercise(page) {
  const errors = [];
  const saved = [];
  let session = null;
  page.setDefaultTimeout(5000);
  page.on('pageerror', error => errors.push(error.message));
  // Every request is fulfilled here. The test never connects to a running server.
  await page.route('**/*', route => {
    const request = route.request();
    const url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    const file = url.pathname === '/' ? '/index.html' : url.pathname;
    if (/^\/(?:vendor\/)?[\w.-]+\.(?:js|css|html)$/.test(file)) {
      return route.fulfill({ path: path.join(assets, file) });
    }
    const json = (body, status = 200) => route.fulfill({ json: body, status });
    switch (request.method() + ' ' + url.pathname) {
      case 'GET /api/me': return session ? json(session) : json({ error: '未登录' }, 401);
      case 'POST /api/login': {
        const { username, password } = request.postDataJSON();
        if (!accounts[username] || accounts[username] !== password) return json({ error: '登录失败' }, 401);
        session = { user: { id: username, username, role: 'user' }, csrf: 'test' };
        return json(session);
      }
      case 'GET /api/targets': return json({ targets: [] });
      case 'POST /api/logout': session = null; return json({});
      case 'POST /api/register': return json({ message: '等待审核' });
      default: errors.push('Unexpected request to ' + url.pathname); return route.abort();
    }
  });

  // Use Chrome's PasswordCredential constructor but never write to a real password manager.
  await page.exposeFunction('observeStore', (id, value, native) => {
    saved.push({ id, matches: value === accounts[id], native });
  });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'credentials', { value: {
      async store(credential) {
        await window.observeStore(credential.id, credential.password, credential instanceof PasswordCredential);
        return credential;
      },
      async get() { return null; },
      async preventSilentAccess() {},
    } });
  });

  const username = page.locator('#username');
  const rememberName = page.locator('#remember-username');
  const rememberPassword = page.locator('#remember-password');
  async function checkStorage() {
    const state = await page.context().storageState({ indexedDB: true });
    const all = JSON.stringify([state, await page.evaluate(() => ({ ...sessionStorage }))]);
    for (const secret of [...Object.values(accounts), rejected, registration]) {
      assert(!all.includes(secret), 'A password was written to page storage');
    }
  }
  async function checkForm(name, storePassword) {
    await page.waitForSelector('#auth-form');
    assert.equal(await username.inputValue(), name);
    assert.equal((await page.inputValue('#password')).length, 0, 'Page filled in a password');
    assert.equal(await rememberName.isChecked(), Boolean(name));
    assert.equal(await rememberPassword.isChecked(), storePassword);
    await checkStorage();
  }
  async function submit(secret, success) {
    await page.fill('#password', secret);
    await page.click('#auth-submit');
    await page.waitForSelector(success ? '#workspace' : '#auth-error:not(:empty)');
    await checkStorage();
  }
  async function logoutAndRefresh(name, storePassword) {
    await page.click('#logout');
    await checkForm(name, storePassword);
    await page.reload();
    await checkForm(name, storePassword);
  }

  await page.goto(origin);
  await checkForm('', false);
  await page.setViewportSize({ width: 320, height: 640 });
  await rememberPassword.check();
  assert(await rememberName.isChecked(), 'Remember password must enable remember username');
  assert(await page.evaluate(() => {
    const form = document.getElementById('auth-form');
    const controls = [...form.querySelectorAll('input[type=checkbox]')].map(el => el.labels[0]);
    return document.documentElement.scrollWidth <= innerWidth && form.scrollWidth <= form.clientWidth + 1 &&
      controls.length === 2 && controls.every(label => {
        const box = label.getBoundingClientRect();
        return box.left >= 0 && box.right <= innerWidth && box.width > 0;
      });
  }), 'Login options overflow at 320px');
  await rememberName.uncheck();
  assert(!await rememberPassword.isChecked(), 'Clearing username must clear password consent');
  await page.setViewportSize({ width: 1280, height: 800 });

  await username.fill('alice');
  await rememberPassword.check();
  await submit(rejected, false);
  assert.deepEqual(saved, []);
  await page.reload();
  await checkForm('', false);
  await username.fill('alice');
  await rememberName.check();
  await submit(accounts.alice, true);
  await logoutAndRefresh('alice', false);
  assert.deepEqual(saved, []);
  console.log('Mobile layout, option dependencies, failed login and username-only login passed');

  await rememberPassword.check();
  await submit(accounts.alice, true);
  await logoutAndRefresh('alice', true);
  const expected = [{ id: 'alice', matches: true, native: true }];
  assert.deepEqual(saved, expected);
  await page.fill('#password', accounts.alice);
  await username.fill('bob');
  assert.equal((await page.inputValue('#password')).length, 0, 'Password followed a different account');
  assert(await rememberName.isChecked());
  assert(!await rememberPassword.isChecked(), 'Password consent followed a different account');
  await submit(rejected, false);
  await page.reload();
  await checkForm('alice', true);

  await page.click('#auth-switch');
  await page.waitForSelector('#register-form');
  assert(!await rememberPassword.isVisible() && !await rememberName.isVisible());
  await page.fill('#register-username', 'charlie');
  await page.fill('#register-password', registration);
  await page.fill('#confirm-password', registration);
  await page.click('#register-submit');
  await page.waitForSelector('#auth-result');
  assert.equal(await username.inputValue(), 'charlie');
  assert(!await rememberPassword.isChecked());
  await checkStorage();
  await page.reload();
  await checkForm('alice', true);
  await rememberPassword.uncheck();
  await page.reload();
  await checkForm('alice', false);
  await username.fill('bob');
  await submit(accounts.bob, true);
  await logoutAndRefresh('bob', false);
  await rememberName.uncheck();
  await page.reload();
  await checkForm('', false);
  await username.fill('bob');
  await submit(accounts.bob, true);
  await logoutAndRefresh('', false);
  assert.deepEqual(saved, expected, 'Unexpected password manager call');
  assert.deepEqual(errors, []);
  console.log('Credential handoff, registration, account switching, opt-out and password storage checks passed');
}

async function main() {
  const browser = await chromium.launch({ executablePath: process.env.CHROME || '/usr/bin/google-chrome' });
  try {
    await exercise(await browser.newPage({ serviceWorkers: 'block' }));
  } finally {
    await browser.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
