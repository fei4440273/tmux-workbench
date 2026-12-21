(() => {
  'use strict';

  const maxBytes = 64 * 1024;
  // Bound the DOM too. A short file can contain thousands of empty cells.
  const maxItems = 10000;

  function element(tag, text) {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    return el;
  }

  function markdown(root, text) {
    let fence = null, list = null, count = 0;
    const lines = [];
    function paragraph() {
      if (lines.length) root.append(element('p', lines.join('\n')));
      lines.length = 0;
    }
    for (const line of text.split(/\r\n?|\n/)) {
      if (fence) {
        const end = /^ {0,3}(```+|~~~+)[ \t]*$/.exec(line);
        if (end && end[1].startsWith(fence)) {
          const pre = element('pre');
          pre.append(element('code', lines.length ? lines.join('\n') + '\n' : ''));
          root.append(pre);
          lines.length = 0;
          fence = null;
        } else lines.push(line);
        continue;
      }
      const open = /^ {0,3}(```+|~~~+)/.exec(line);
      const heading = /^ {0,3}(#{1,6})[ \t]+/.exec(line);
      const item = /^ {0,3}(?:[-*+]|(\d{1,9})[.)])[ \t]+/.exec(line);
      if (!item) list = null;
      if (open || heading || item || !line.trim()) paragraph();
      if (open) {
        fence = open[1];
      } else if (heading) {
        root.append(element('h' + heading[1].length, line.slice(heading[0].length)));
      } else if (item) {
        const tag = item[1] ? 'ol' : 'ul';
        if (list?.localName !== tag) {
          list = element(tag);
          if (item[1]) list.start = Number(item[1]);
          root.append(list);
        }
        list.append(element('li', line.slice(item[0].length)));
      } else if (line.trim()) {
        lines.push(line);
        continue;
      } else continue;
      if (++count > maxItems) return false;
    }
    if (fence) return false;
    paragraph();
    if (window.renderMathInElement && /(?:\$|\\[[(])/.test(text)) {
      // Use native MathML so math follows the reading theme and needs no external fonts.
      window.renderMathInElement(root, {
        output:'mathml', trust:false, strict:'ignore', maxSize:20, maxExpand:300,
        delimiters:[
          {left:'$$', right:'$$', display:true}, {left:'\\[', right:'\\]', display:true},
          {left:'\\(', right:'\\)', display:false}, {left:'$', right:'$', display:false}
        ],
        errorCallback() {} // Keep invalid markup in its original text form.
      });
    }
    return root.hasChildNodes();
  }

  function delimited(root, text, separator) {
    const rows = [];
    let row = [], field = '', quoted = false, closed = false, count = 0;
    for (let i = 0; i <= text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === undefined) return false;
        if (ch !== '"') field += ch;
        else if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          quoted = false;
          closed = true;
        }
      } else if (ch === separator || ch === '\n' || ch === '\r' || ch === undefined) {
        if (ch === undefined && !row.length && !field && !closed) break;
        if (++count > maxItems) return false;
        row.push(field);
        field = '';
        closed = false;
        if (ch === separator) continue;
        if (rows.length && row.length !== rows[0].length) return false;
        rows.push(row);
        row = [];
        if (ch === '\r' && text[i + 1] === '\n') i++;
      } else if (closed) return false;
      else if (ch === '"') {
        if (field) return false;
        quoted = true;
      } else field += ch;
    }
    if (!rows.length || rows[0].length < 2) return false;
    const table = element('table');
    const head = table.createTHead(), body = table.createTBody();
    rows.forEach((cells, index) => {
      const tr = (index ? body : head).insertRow();
      for (const cell of cells) tr.append(element(index ? 'td' : 'th', cell));
    });
    root.append(table);
    return true;
  }

  window.ArisReader = {
    build(path, text) {
      if (typeof path !== 'string' || typeof text !== 'string' || text.length > maxBytes) return null;
      const extension = /\.(md|markdown|csv|tsv)$/i.exec(path)?.[1].toLowerCase();
      if (!extension || text.includes('\0') || new TextEncoder().encode(text).length > maxBytes) return null;
      const root = element('div');
      root.className = 'reading';
      const source = text.replace(/^\uFEFF/, '');
      const ok = (extension === 'md' || extension === 'markdown') ? markdown(root, source)
        : delimited(root, source, extension === 'csv' ? ',' : '\t');
      return ok ? root : null;
    }
  };
})();
