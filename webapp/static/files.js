// Shared document manager. Use text nodes for all filenames and editor tokens.
window.WorkbenchFiles = (() => {
  'use strict';
  const images = {png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', webp:'image/webp', gif:'image/gif'};
  const ext = name => name.split('.').at(-1).toLowerCase();
  const isImage = item => !item.folder && Object.hasOwn(images, ext(item.name));
  const editable = item => !item.folder && item.size <= 256 * 1024 && !isImage(item) &&
    !/\.(?:pdf|docx|pptx|xlsx|zip|gz|tar|bin|exe|so|npy|pt)$/i.test(item.name);
  const unbase64 = data => Uint8Array.fromBase64 ? Uint8Array.fromBase64(data)
    : Uint8Array.from(atob(data), c => c.charCodeAt(0));
  function node(tag, css = '', label = '') {
    const el = document.createElement(tag);
    el.className = css;
    el.textContent = label;
    return el;
  }
  function button(name, fn, css = '') {
    const btn = node('button', css, name);
    btn.type = 'button';
    btn.onclick = fn;
    return btn;
  }
  function highlight(code, value, name) {
    const tokens = /"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|(?:#|\/\/)[^\n]*|\b(?:def|class|const|function|let|var|async|await|return|import|from|as|try|except|finally|raise|if|for|while|in|or|and|not|else|elif|with|break|continue|yield|switch|case|true|false|null|None|True|False|print|export|pass)\b|\b\d+(?:\.\d+)?\b|^[ \t]*[\w-]+(?=:)/gm;
    const fragment = document.createDocumentFragment();
    let start = 0, count = 0;
    for (const token of value.matchAll(tokens)) {
      if (++count > 12000) break;
      const part = token[0];
      const style = /^(#|\/\/)/.test(part) ? (/\.md$/i.test(name) ? 'keyword' : 'comment')
        : /^["']/.test(part) ? 'string' : /^\d/.test(part) ? 'number' : 'keyword';
      fragment.append(value.slice(start, token.index), node('span', 'fm-' + style, part));
      start = token.index + part.length;
    }
    fragment.append(value.slice(start) + '\n');
    code.replaceChildren(fragment);
  }

  function create({dialog, view, load, destination, allowed}) {
    const bar = node('div', 'fm-bar');
    const menu = node('div', 'fm-menu');
    const sheet = node('dialog', 'fm-sheet');
    sheet.setAttribute('aria-labelledby', 'fm-title');
    const title = node('h2');
    title.id = 'fm-title';
    const note = node('p', 'fm-note');
    const body = node('div', 'fm-body');
    const error = node('div', 'fm-error');
    error.setAttribute('role','alert');
    const actions = node('div', 'fm-actions');
    const cancel = button('关闭', () => sheet.requestClose ? sheet.requestClose() : requestClose());
    const ok = button('确定');
    ok.className = 'primary';
    actions.append(cancel, ok);
    sheet.append(title, note, body, error, actions);
    document.body.append(sheet);
    view.before(bar);
    dialog.append(menu);
    let cwd = '', epoch = 0, busy = false, dirty = false, menuAnchor;
    const selected = new Set();
    const revoke = [];
    bar.hidden = menu.hidden = true;

    function closeMenu() {
      menu.hidden = true;
      menu.replaceChildren();
    }
    function clearSheet() {
      busy = dirty = false;
      for (const url of revoke.splice(0)) URL.revokeObjectURL(url);
      sheet.className = 'fm-sheet';
      title.textContent = note.textContent = error.textContent = '';
      body.replaceChildren();
      ok.hidden = true;
      ok.disabled = cancel.disabled = body.inert = false;
      ok.onclick = null;
      ok.className = 'primary';
      cancel.textContent = '关闭';
      sheet.onkeydown = null;
    }
    function requestClose() {
      if (!busy && (!dirty || confirm('放弃尚未保存的更改？'))) sheet.close();
    }
    sheet.oncancel = e => { e.preventDefault(); requestClose(); };
    sheet.onclose = () => { if (!sheet.open) clearSheet(); };
    function reset() {
      epoch++;
      if (sheet.open) sheet.close();
      closeMenu();
      bar.hidden = true;
      bar.replaceChildren();
      selected.clear();
      cwd = '';
    }
    dialog.addEventListener('pointerdown', e => { if (!menu.contains(e.target)) closeMenu(); });
    dialog.addEventListener('cancel', e => {
      if (menu.hidden) return;
      e.preventDefault();
      closeMenu();
      menuAnchor?.focus();
    });
    view.addEventListener('scroll', closeMenu);
    window.addEventListener('resize', closeMenu);

    function open(label, prompt = '') {
      closeMenu();
      clearSheet();
      title.textContent = label;
      note.textContent = prompt;
      if (!sheet.open) sheet.showModal();
    }
    function submit(label, handler, danger = false) {
      ok.hidden = false;
      ok.textContent = label;
      cancel.textContent = '取消';
      if (danger) ok.className = 'danger';
      ok.onclick = () => run(handler);
    }
    async function run(handler) {
      if (busy || !allowed() || !dialog.open) return;
      const stamp = epoch;
      busy = true;
      ok.disabled = cancel.disabled = body.inert = true;
      error.textContent = '';
      try {
        await handler();
      } catch (err) {
        if (stamp === epoch && sheet.open) error.textContent = err.message || '操作失败';
      } finally {
        if (stamp === epoch) busy = ok.disabled = cancel.disabled = body.inert = false;
      }
    }
    async function post(op, params = {}) {
      const stamp = epoch;
      const data = await window.WB.post('/api/files', {...params, op, session:destination().session, path:cwd});
      if (stamp !== epoch || !dialog.open || !sheet.open) throw new Error('窗口已关闭');
      return data;
    }
    function complete(target = cwd) {
      sheet.close();
      destination().onUploaded?.();
      load(target);
    }

    function ask(label, prompt, fields, action) {
      open(label, prompt);
      const inputs = fields.map(([caption, value]) => {
        const row = node('label', 'fm-label', caption);
        const input = node('input');
        input.value = value;
        input.autocomplete = 'off';
        input.onkeydown = event => {
          if (event.key === 'Enter' && !event.isComposing) {
            event.preventDefault(); ok.click();
          }
        };
        row.append(input);
        body.append(row);
        return input;
      });
      submit(label, () => action(...inputs.map(el => el.value.trim())));
      inputs[0].focus();
      inputs[0].select();
    }
    function make(folder) {
      ask(folder ? '新建文件夹' : '新建文件', cwd, [['名称', '']], async name => {
        await post(folder ? 'mkdir' : 'create', {name});
        complete();
      });
    }
    function relocate(name, mode) {
      const label = {move:'移动', rename:'重命名', copy:'复制'}[mode];
      const copy = mode === 'copy', rename = mode === 'rename';
      const fields = [['名称', copy ? '副本-' + name : name]];
      if (!rename) fields.push(['目标目录（当前工作区内的绝对路径）', cwd]);
      ask(label, name, fields, async (next, directory = cwd) => {
        if (!next || next.includes('/') || !directory.startsWith('/')) throw new Error('请检查文件名和目录');
        await post(copy ? 'copy' : 'move', {name, target:directory + '/' + next});
        complete();
      });
    }
    function remove(name) {
      open('移入回收站？', '「' + name + '」将从当前目录移除，可在本目录的回收站中恢复。');
      submit('移入回收站', async () => { await post('trash', {name}); complete(); }, true);
    }
    function trash() {
      open('回收站', '当前目录 · ' + cwd);
      run(async () => {
        const {items} = await post('trash-list');
        if (!items.length) body.append(node('p','fm-note','本目录的回收站为空。'));
        for (const item of items) {
          const row = node('div', 'fm-trash-entry');
          const desc = node('span', '', item.name);
          desc.append(node('small', '', new Date(item.time * 1000).toLocaleString('zh-CN')));
          row.append(desc, button('恢复', () => run(async () => {
            await post('restore', {name:item.name, key:item.key});
            complete();
          })));
          body.append(row);
        }
      });
    }
    function archive(names) {
      ask('压缩为 ZIP', '共 ' + names.length + ' 项 · 最多 128 MiB，自动跳过隐藏文件。',
        [['压缩包名称', (names.length > 1 ? '成果文件' : names[0]) + '.zip']], async target => {
          await post('zip', {names, target});
          complete();
        });
    }
    function extract(name) {
      ask('解压 ZIP', '解压到本目录下的新文件夹，最多 128 MiB。', [['文件夹名称',name.slice(0,-4)]],
        async target => { await post('unzip', {name,target}); complete(); });
    }
    async function blobFor(name, key) {
      const parts = [];
      let offset = 0, revision;
      do {
        const result = await post(key ? 'batch-part' : 'download', {name, key, offset, revision});
        const chunk = unbase64(result.data);
        parts.push(chunk);
        if (!chunk.length && offset < result.size) throw new Error('读取中断');
        offset += chunk.length;
        revision = result.revision;
        if (offset === result.size) break;
        note.textContent = name + ' · ' + Math.floor(offset * 100 / result.size) + '%';
      } while (true);
      return new Blob(parts, {type:!key && Object.hasOwn(images,ext(name)) ? images[ext(name)] : 'application/octet-stream'});
    }
    function download(names, zip) {
      open(zip ? '打包下载' : '下载', '正在准备文件…');
      run(async () => {
        const name = zip ? '成果文件.zip' : names[0];
        const key = zip ? (await post('batch', {names})).key : '';
        const link = node('a');
        link.href = URL.createObjectURL(await blobFor(name, key));
        link.download = name;
        link.click();
        setTimeout(() => URL.revokeObjectURL(link.href), 60000);
        sheet.close();
      });
    }
    function clipboard(name) {
      closeMenu();
      const text = cwd + '/' + name;
      const stamp = epoch;
      navigator.clipboard.writeText(text).then(() => {
        if (stamp === epoch) document.getElementById('document-status').textContent = '已复制路径 · ' + text;
      }).catch(() => {
        if (stamp !== epoch) return;
        open('复制路径', '请手动复制路径。');
        const input = node('input');
        input.readOnly = true;
        input.value = text;
        body.append(input);
        input.select();
      });
    }
    function insert(name) {
      closeMenu();
      const path = cwd + '/' + name;
      const result = window.WB.insert("'" + path.replaceAll("'", "'\"'\"'") + "'");
      if (result !== false) dialog.close();
      else document.getElementById('document-status').textContent = '请先连接终端。';
    }

    function edit(name) {
      open(name, '正在读取…');
      sheet.classList.add('fm-editor');
      run(async () => {
        const {data, revision} = await post('edit', {name});
        const initial = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(unbase64(data));
        const wrap = node('div', 'fm-code');
        const code = node('pre');
        code.setAttribute('aria-hidden','true');
        const input = node('textarea');
        input.value = initial;
        input.setAttribute('aria-label', '编辑 ' + name);
        input.spellcheck = false;
        input.wrap = 'off';
        input.autocapitalize = 'off';
        input.autocomplete = 'off';
        wrap.append(code, input);
        body.append(wrap);
        const start = input.value;
        function sync() {
          code.style.transform = 'translate(' + -input.scrollLeft + 'px,' + -input.scrollTop + 'px)';
        }
        function paint() {
          dirty = input.value !== start;
          highlight(code, input.value, name);
          sync();
        }
        input.oninput = paint;
        input.onscroll = sync;
        input.onkeydown = event => {
          if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's') {
            event.preventDefault(); ok.click();
          }
          if (event.key === 'Tab' && !event.shiftKey) {
            event.preventDefault();
            input.setRangeText('    ', input.selectionStart, input.selectionEnd, 'end');
            paint();
          }
        };
        paint();
        note.textContent = 'UTF-8 · 最多 256 KiB · Ctrl + S 保存';
        submit('保存', async () => {
          if (!dirty) { sheet.close(); return; }
          const text = initial.includes('\r\n') ? input.value.replaceAll('\n','\r\n') : input.value;
          const bytes = new TextEncoder().encode(text);
          if (bytes.length > 256 * 1024) throw new Error('最多可保存 256 KiB 文本');
          let key, offset = 0;
          do {
            const chunk = bytes.subarray(offset, offset + 6500);
            const result = await post('save', {name, revision, offset, key,
              final:offset + chunk.length === bytes.length, data:btoa(String.fromCharCode(...chunk))});
            key = result.key;
            offset += chunk.length;
          } while (offset < bytes.length);
          complete();
        });
        setTimeout(() => { if (input.isConnected) input.focus(); });
      });
    }
    function zoom(img, field, percent) {
      img.style.maxWidth = img.style.maxHeight = percent ? 'none' : '100%';
      img.style.width = percent ? (img.naturalWidth * percent / 100) + 'px' : 'auto';
      field.textContent = percent ? percent + '%' : '适应窗口';
    }
    function compare(items) {
      open('图片对比', '同步缩放选中的图片');
      sheet.classList.add('fm-compare');
      run(async () => {
        const list = [];
        for (const item of items) {
          const blob = await blobFor(item.name);
          const img = new Image();
          img.src = URL.createObjectURL(blob);
          revoke.push(img.src);
          img.alt = item.name;
          const figure = node('figure');
          const field = node('div');
          field.append(img);
          figure.append(node('figcaption','',item.name),field);
          body.append(figure);
          list.push(img);
        }
        note.replaceChildren();
        controls(note, list);
      });
    }
    function controls(box, list) {
      let percent = 0;
      const label = node('span','','适应窗口');
      function set(value) {
        percent = value;
        for (const img of list) zoom(img, label, value);
      }
      box.append(button('−', () => set(Math.max(10, (percent || 100) - 25))), label,
        button('+', () => set(Math.min(500, (percent || 100) + 25))), button('原图', () => set(100)),
        button('适应', () => set(0)));
    }
    function options(item, x, y, anchor) {
      if (!allowed()) return;
      const name = item.name;
      closeMenu();
      menuAnchor = anchor;
      const add = (label, fn, style) => menu.append(button(label, fn, style));
      if (editable(item)) add('编辑', () => edit(name));
      add('复制绝对路径', () => clipboard(name));
      add('插入终端', () => insert(name));
      add('重命名', () => relocate(name, 'rename'));
      add('复制到…', () => relocate(name, 'copy'));
      add('移动到…', () => relocate(name, 'move'));
      add('下载', () => download([name], item.folder));
      add('压缩为 ZIP', () => archive([name]));
      if (!item.folder && /\.zip$/i.test(name)) add('解压 ZIP', () => extract(name));
      add('移入回收站', () => remove(name), 'fm-danger');
      menu.hidden = false;
      const rect = dialog.getBoundingClientRect();
      menu.style.left = Math.max(6, Math.min(x - rect.left, rect.width - menu.offsetWidth - 9)) + 'px';
      menu.style.top = Math.max(6, Math.min(y - rect.top, rect.height - menu.offsetHeight - 9)) + 'px';
      menu.firstElementChild.focus({preventScroll:true});
    }
    function entry(btn, item) {
      const row = node('div','fm-row');
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.setAttribute('aria-label', '选择 ' + item.name);
      checkbox.onchange = () => {
        if (checkbox.checked) selected.add(item);
        else selected.delete(item);
        selection();
      };
      const more = button('•••', event => {
        const rect = event.currentTarget.getBoundingClientRect();
        options(item, rect.left, rect.bottom, more);
      }, 'fm-more');
      if (!item.folder && item.previewable === false) btn.onclick = () => more.click();
      more.title = '更多操作 · ' + item.name;
      more.setAttribute('aria-label', more.title);
      row.oncontextmenu = event => {
        event.preventDefault();
        options(item, event.clientX, event.clientY, more);
      };
      row.append(checkbox, btn, more);
      return row;
    }
    function names() { return Array.from(selected, item => item.name); }
    const count = node('small');
    const batch = button('打包下载', () => download(names(), true));
    const zip = button('压缩', () => archive(names()));
    const imagesBtn = button('图片对比', () => compare([...selected]));
    function selection() {
      count.textContent = selected.size ? '已选 ' + selected.size : '';
      batch.disabled = zip.disabled = !selected.size || selected.size > 200;
      imagesBtn.disabled = selected.size < 2 || selected.size > 4 || ![...selected].every(isImage);
      imagesBtn.title = '请勾选 2–4 张图片';
    }
    function folder(path) {
      cwd = path;
      selection();
      bar.hidden = false;
      bar.replaceChildren(button('新建文件', () => make(false)), button('新建文件夹', () => make(true)),
        button('回收站', trash), count, batch, zip, imagesBtn);
    }
    function preview(info, image) {
      cwd = info.parent;
      bar.hidden = false;
      const name = info.path.split('/').at(-1);
      if (image) controls(bar, [image]);
      else if (editable({name, size:info.size})) bar.append(button('编辑', () => edit(name)));
      bar.append(button('复制路径', () => clipboard(name)), button('插入终端', () => insert(name)));
    }
    return {reset, folder, entry, preview, lock(value) { bar.inert = value; if (value) closeMenu(); }};
  }
  return {create};
})();
