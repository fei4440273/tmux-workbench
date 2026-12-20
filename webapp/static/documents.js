// The server resolves paths inside the current session or the active ARIS project.
window.WorkbenchDocuments = (() => {
  'use strict';
  const dialog = document.createElement('dialog');
  dialog.id = 'documents-dialog';
  dialog.setAttribute('aria-labelledby', 'document-title');
  dialog.innerHTML = `
    <div class="doc-head">
      <h2 id="document-title">工作目录</h2>
      <button id="document-source" hidden>原文</button>
      <a id="document-download" hidden download>下载</a>
      <button class="icon" id="document-close" title="关闭" aria-label="关闭文档" autofocus><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6 6 18"/></svg></button>
    </div>
    <form class="doc-location">
      <button class="icon" type="button" id="document-back" title="上一级" aria-label="上一级"><svg viewBox="0 0 24 24"><path d="M12 20V4m-7 7 7-7 7 7"/></svg></button>
      <input id="document-path" aria-label="文件或目录路径" placeholder="粘贴路径，按回车打开" autocomplete="off" spellcheck="false">
      <button type="submit">打开</button>
      <button class="icon" type="button" id="document-refresh" title="刷新" aria-label="刷新文档"><svg viewBox="0 0 24 24"><path d="M20 10a8 8 0 1 0-1 6M20 4v6h-6"/></svg></button>
    </form>
    <section id="document-view" tabindex="0"></section>
    <div id="document-status" role="status"></div>`;
  document.body.append(dialog);
  const get = id => dialog.querySelector('#document-' + id);
  const title = get('title'), pathInput = get('path'), view = get('view'), status = get('status');
  const download = get('download'), back = get('back'), source = get('source');
  const types = {png:'image/png', jpg:'image/jpeg', jpeg:'image/jpeg', gif:'image/gif',
                 webp:'image/webp', pdf:'application/pdf'};
  let request, version = 0, objectURL = '', current = '', parent = null;
  const basename = path => path.split('/').at(-1);
  const extension = path => path.split('.').at(-1).toLowerCase();
  const size = n => n < 1024 ? n + ' B' : n < 1048576 ? Math.ceil(n / 1024) + ' KiB' : (n / 1048576).toFixed(1) + ' MiB';

  function node(tag, value) {
    const el = document.createElement(tag);
    el.textContent = value;
    return el;
  }
  function reset() {
    version++;
    view.replaceChildren();
    view.scrollTop = 0;
    source.hidden = download.hidden = true;
    source.onclick = null;
    download.removeAttribute('href');
    download.removeAttribute('download');
    if (objectURL) URL.revokeObjectURL(objectURL);
    objectURL = '';
  }
  function folder(data) {
    title.textContent = '工作目录';
    const rows = document.createDocumentFragment();
    for (const item of data.entries) {
      const btn = node('button', '');
      btn.className = 'doc-entry';
      btn.dataset.filename = item.name;
      btn.title = item.name;
      const type = node('span', item.folder ? '目录' : extension(item.name).toUpperCase());
      if (item.folder) type.className = 'doc-folder';
      const time = new Date(item.modified * 1000).toLocaleString('zh-CN', {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit'});
      btn.append(type, node('strong',item.name), node('small',time), node('small',item.folder ? '›' : size(item.size)));
      btn.onclick = () => load(data.path + '/' + item.name);
      rows.append(btn);
    }
    if (!rows.childElementCount) rows.append(node('p', '此目录暂无支持的文档。可以粘贴文件路径打开。'));
    view.append(rows);
    status.textContent = data.truncated ? '仅显示 500 项，可在上方粘贴完整路径打开。'
      : '文档按修改时间排列 · 点击终端中的文件路径也可打开 · 单个文件上限 32 MiB';
  }

  function htmlReport(text) {
    // Parse inertly. Only static content is shown in an opaque, script-free frame.
    const template = document.createElement('template');
    template.innerHTML = text;
    for (const el of template.content.querySelectorAll('script,iframe,object,embed,meta,base,link,template,form,foreignObject')) el.remove();
    for (const el of template.content.querySelectorAll('a,area')) {
      el.removeAttribute('href');
      el.removeAttribute('xlink:href');
    }
    const frame = document.createElement('iframe');
    frame.setAttribute('sandbox', '');
    frame.title = '静态 HTML 预览';
    frame.srcdoc = `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; form-action 'none'; base-uri 'none'"><style>body{padding:16px;overflow-wrap:anywhere}img{max-width:100%}</style>` + template.innerHTML;
    return frame;
  }

  async function file(info, parts, stamp) {
    const name = basename(info.path), ext = extension(name);
    const mime = types[ext] || 'application/octet-stream';
    const blob = new Blob(parts, { type:mime });
    title.textContent = title.title = name;
    status.textContent = size(info.size) + ' · 只读';
    objectURL = URL.createObjectURL(blob);
    download.href = objectURL;
    download.download = name;
    download.hidden = false;
    if (mime.startsWith('image/')) {
      const image = new Image();
      image.alt = name;
      image.src = objectURL;
      image.onerror = () => { if (stamp === version) status.textContent = '无法预览此图片，请下载后查看。'; };
      view.append(image);
    } else if (ext === 'pdf' && navigator.pdfViewerEnabled === false) {
      view.append(node('p','此浏览器不支持内嵌 PDF。请点击「下载」查看。'));
    } else if (ext === 'pdf') {
      const frame = document.createElement('iframe');
      frame.src = objectURL;
      frame.title = name;
      view.append(frame);
      status.textContent += ' · 浏览器未显示 PDF 时可下载查看';
    } else if (['docx','xlsx','pptx'].includes(ext)) {
      view.append(node('p','请点击「下载」，在本机使用 Office 或 WPS 打开。'));
    } else {
      const limit = 1024 * 1024;
      const text = await blob.slice(0, limit).text();
      if (stamp !== version) return;
      const raw = node('pre',text || '文件为空');
      const html = ext === 'html' || ext === 'htm';
      const formatted = info.size > limit ? null : html ? htmlReport(text) : ArisReader.build(info.path, text);
      if (info.size > limit) status.textContent += ' · 仅预览前 1 MiB，请下载完整文件';
      else if (html) status.textContent += ' · 静态预览，脚本和外部资源已禁用';
      if (formatted) {
        source.hidden = false;
        source.textContent = '原文';
        source.onclick = () => {
          const showRaw = view.firstChild === formatted;
          view.replaceChildren(showRaw ? raw : formatted);
          source.textContent = showRaw ? '预览' : '原文';
        };
      }
      view.append(formatted || raw);
    }
  }

  async function load(path) {
    reset();
    const stamp = version;
    title.textContent = '正在读取…';
    title.title = status.textContent = '';
    current = path;
    pathInput.value = path;
    parent = '';
    back.disabled = !path;
    try {
      const data = await request({path});
      if (stamp !== version || !dialog.open) return;
      current = pathInput.value = data.path;
      pathInput.scrollLeft = pathInput.scrollWidth;
      parent = data.parent;
      back.disabled = !parent;
      if (data.entries) return folder(data);
      const parts = [];
      let chunk = data, offset = 0;
      while (true) {
        const bytes = Uint8Array.fromBase64 ? Uint8Array.fromBase64(chunk.data)
          : Uint8Array.from(atob(chunk.data), ch => ch.charCodeAt(0));
        parts.push(bytes);
        offset += bytes.length;
        if (offset >= data.size) break;
        if (!bytes.length) throw new Error('文件读取中断');
        status.textContent = '正在读取 ' + size(offset) + ' / ' + size(data.size);
        chunk = await request({path:current, offset, revision:data.revision});
        if (stamp !== version || !dialog.open) return;
        if (chunk.revision !== data.revision) throw new Error('文件已更新，请刷新。');
      }
      await file(data, parts, stamp);
    } catch (error) {
      if (stamp !== version || !dialog.open) return;
      title.textContent = '无法打开';
      view.replaceChildren(node('p',error.message));
      status.textContent = '请检查路径，或返回工作目录。';
    }
  }
  dialog.querySelector('form').onsubmit = event => {
    event.preventDefault();
    let path = pathInput.value.trim();
    if (/^file:\/\/\//i.test(path)) {
      try { path = decodeURIComponent(path.slice(7)); } catch {}
    }
    load(path);
  };
  back.onclick = () => load(parent || '');
  get('refresh').onclick = () => load(current);
  get('close').onclick = () => dialog.close();
  dialog.onclose = () => {
    reset();
    request = parent = null;
    title.title = title.textContent = current = pathInput.value = status.textContent = '';
  };
  return {
    open(fetchDocument, path = '') {
      request = fetchDocument;
      if (!dialog.open) dialog.showModal();
      load(path);
    }
  };
})();
