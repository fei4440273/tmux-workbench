// Run with node tests/task-events.cjs, playwright-core and Chrome.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright-core');

(async () => {
  const browser = await chromium.launch({executablePath:process.env.CHROME || '/usr/bin/google-chrome',
    args:['--no-proxy-server', '--disable-background-networking']});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', err => errors.push(err.message));
    await page.setContent('<div id="term"></div>');
    const root = path.resolve(__dirname,'../webapp/static');
    await page.addStyleTag({path:path.join(root,'vendor/xterm.css')});
    await page.addScriptTag({path:path.join(root,'vendor/xterm.js')});
    await page.addScriptTag({path:path.join(root,'tasks.js')});
    const events = await page.evaluate(async () => {
      const term = new Terminal({cols:100,rows:24});
      term.open(document.getElementById('term'));
      const history = [];
      WBTasks.watch(term,'test',(kind,text) => history.push([kind,text]));
      const pause = ms => new Promise(resolve => setTimeout(resolve,ms));
      const write = data => new Promise(resolve => term.write(data,resolve));
      const enter = async command => {
        term.input(command,true);
        await write(command);
        term.input('\r',true);
        await write('\r\n');
      };
      await write('Error: private-old\r\nWould you like to proceed?\r\nphl@host:~$ ');
      await pause(400);
      const startup = history.length;
      await enter('first');
      await write('private text\r\nphl@host:~$ ');
      await pause(460);
      await enter('second');
      await write('Would you like to proceed? [y/N] ');
      await pause(460);
      await write('  ');
      await pause(460);
      await enter('y');
      await write('Traceback (most recent call last):\r\nValueError: private failure\r\nphl@host:~$ ');
      await pause(460);
      await enter('third');
      await write('Training completed\r\nphl@host:~$ ');
      await pause(460);
      await write('\x1b]133;C\x07\x1b]133;D;1\x07\x1b]133;C\x07\x1b]133;D;0\x07');
      await enter('AI');
      await write('• Working (esc to interrupt)');
      await pause(460);
      await write('\r\x1b[2K› next task');
      await pause(1800);
      await enter('abort');
      term.input('\x03',true);
      await write('Error: previous failure');
      await pause(460);
      await enter('dispose');
      await write('Error: ignored after disposal');
      term.dispose();
      await pause(400);
      return {history,startup};
    });
    assert.deepEqual(errors,[]);
    assert.equal(events.startup,0);
    assert(!JSON.stringify(events).includes('private'));
    assert.deepEqual(events.history.map(item => item[0]), [
      'busy','idle','busy','waiting','busy','error','busy','done',
      'busy','error','busy','done','busy','done','busy','idle','busy'
    ]);
    console.log('Task event debouncing, shell return, approval, errors, OSC 133, AI idle, cancellation and cleanup passed');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode=1; });
