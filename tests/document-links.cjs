// Run with playwright-core and Chrome, e.g. node tests/document-links.cjs.
'use strict';
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright-core');

async function main() {
  const browser = await chromium.launch({executablePath: process.env.CHROME || '/usr/bin/google-chrome'});
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const asset = file => path.join(__dirname, '../webapp/static', file);
    await page.setContent('<div id="terminal"></div>');
    await page.addStyleTag({path:asset('vendor/xterm.css')});
    await page.addScriptTag({path:asset('vendor/xterm.js')});
    await page.addScriptTag({path:asset('document-links.js')});
    const screen = await page.evaluate(async () => {
      const term = window.term = new Terminal({cols:55, rows:14});
      term.open(document.getElementById('terminal'));
      window.opened = [];
      window.sent = [];
      DocumentLinks.attach(term, file => opened.push(file));
      term.onData(data => sent.push(data));
      term.onBinary(data => sent.push(data));
      // Alternate screen, drag tracking, SGR mouse reporting, as in tmux.
      await new Promise(done => term.write('\x1b[?1049h\x1b[?1002h\x1b[?1006h' + [
        '文件：/home/phl/文章.pdf，./文档/图片.PNG',
        "out: 'results/final report.md' and ~/data.tsv",
        'file:///home/phl/hello%20there.html',
        'txt README.txt:20:5 data.csv.',
        'https://example.test/foo.pdf http://e.io/remote.md',
        'not-file.md.exe ftp://example.io/doc.txt',
        'x'.repeat(42) + ' ./wrapping/very-long-name.docx',
        'out: plots/some\\ file.json',
        'notes 🐶 统计.pptx',
        'file://remote.test/home/phl/bad.md',
        'out /home/phl/实验 01/报告.md /a/another.pdf',
        'cd /home/phl/ && cat notes.md',
        'https://example.test/a,b.pdf'
      ].join('\r\n'), done));
      const rect = term.element.querySelector('.xterm-screen').getBoundingClientRect();
      return {x:rect.left, y:rect.top, w:rect.width / term.cols, h:rect.height / term.rows};
    });
    const point = (col,row) => [screen.x + (col + .5) * screen.w, screen.y + (row + .5) * screen.h];
    const expected = [];
    async function click(col, row, file) {
      await page.mouse.click(...point(col,row));
      if (file) expected.push(file);
      assert.deepEqual(await page.evaluate(() => opened), expected, 'Click at ' + [col,row]);
    }
    await click(6,0,'/home/phl/文章.pdf');
    await click(30,0,'./文档/图片.PNG');
    await click(22,1,'results/final report.md');
    await click(40,1,'~/data.tsv');
    await click(18,2,'/home/phl/hello there.html');
    await click(4,3,'README.txt');
    await click(22,3,'data.csv');
    await click(44,6,'./wrapping/very-long-name.docx');
    await click(12,7,'./wrapping/very-long-name.docx');
    await click(10,8,'plots/some file.json');
    await click(12,9,'统计.pptx');
    await click(9,11,'/home/phl/实验 01/报告.md');
    await click(36,11,'/a/another.pdf');
    await click(22,12,'notes.md');
    assert.deepEqual(await page.evaluate(() => sent), [], 'Document clicks reached the terminal');
    await click(23,4);
    await click(45,4);
    await click(4,5);
    await click(32,5);
    await click(28,10);
    await click(26,13);
    assert((await page.evaluate(() => sent)).length > 0, 'Terminal mouse reporting was disabled');
    await page.mouse.click(...point(8,0), {button:'right'});
    await page.mouse.move(...point(9,0));
    await page.keyboard.down('Shift');
    await page.mouse.down();
    await page.mouse.move(...point(17,0), {steps:4});
    await page.mouse.up();
    await page.keyboard.up('Shift');
    assert(await page.evaluate(() => term.hasSelection()), 'Shift-drag lost its selection');
    await page.mouse.move(...point(9,0));
    await page.mouse.down();
    await page.mouse.move(...point(17,0), {steps:4});
    await page.mouse.up();
    assert.deepEqual(await page.evaluate(() => opened), expected, 'Right click or drag opened a document');
    // Output can change beneath a stationary mouse.
    await page.mouse.move(...point(9,0));
    await page.evaluate(() => new Promise(done => term.write('\x1b[1;1H\x1b[2KRefresh: new-report.md', done)));
    await page.mouse.down();
    await page.mouse.up();
    expected.push('new-report.md');
    assert.deepEqual(await page.evaluate(() => opened), expected, 'Document changed before click');
    await page.evaluate(() => term.dispose());
    assert.deepEqual(errors, []);
    console.log('Terminal document clicks, wide cells, wrapping, URL exclusion and mouse handling passed');
  } finally {
    await browser.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
