// Each socket owns one file. Bound the number of unacknowledged bytes even
// when the user's disk is slower than the connection to the gateway.
window.WorkbenchUpload = (() => {
  const chunkSize = 256 * 1024;
  const windowSize = 4 * chunkSize;

  const blockSize = 8 * 1024 ** 2;
  const hex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
  async function send({session, csrf, path, file, signal, onProgress, relative = ''}) {
    let key, resume = '';
    if (file.size >= blockSize && crypto.subtle && window.WB?.uid) {
      const spec = JSON.stringify([WB.uid, path, relative, file.name, file.size, file.lastModified]);
      key = 'wb-resume-' + hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(spec))));
      try {
        resume = localStorage.getItem(key) || hex(crypto.getRandomValues(new Uint8Array(16)));
        localStorage.setItem(key, resume);
      } catch { resume = ''; }
    }
    return new Promise((resolve, reject) => {
      const aborted = () => new DOMException('已取消上传', 'AbortError');
      if (signal?.aborted) return reject(aborted());
      const url = new URL('/upload', location.href);
      url.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = new WebSocket(url);
      let settled = false, finishing = false, offset = 0, acknowledged = 0, timer;

      function end(error) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', cancel);
        socket.close();
        if (key && (!error || error.name === 'AbortError')) {
          try { localStorage.removeItem(key); } catch {}
        }
        if (error) reject(error);
        else resolve({name:file.name, size:file.size});
      }
      function cancel() {
        if (socket.readyState === WebSocket.OPEN && !finishing) socket.send('cancel');
        end(aborted());
      }
      function timeout() {
        clearTimeout(timer);
        timer = setTimeout(() => end(new Error('上传超时，请刷新目录后重试')), 100000);
      }
      signal?.addEventListener('abort', cancel, {once:true});
      timeout();
      socket.onopen = () => {
        socket.send(JSON.stringify({session, csrf, path, relative, resume, name:file.name, size:file.size}));
      };
      socket.onclose = event => {
        const message = event.code === 4001 ? '登录已过期，请重新登录'
          : event.code === 4008 ? '上传连接忙或已超时，请稍后重试'
          : '上传中断，请刷新目录后重试';
        end(new Error(message));
      };
      socket.onmessage = async event => {
        if (settled) return;
        try {
          const result = JSON.parse(event.data);
          if (result.error) return end(new Error(result.error));
          if (result.done && finishing && result.size === file.size && result.name === file.name) return end();
          const count = result.received;
          if (offset === 0 && resume && count > 0 && count <= file.size) {
            // Verify every retained block before appending new bytes.
            for (let begin = 0; begin < count; begin += blockSize) {
              const block = await file.slice(begin, Math.min(begin + blockSize, count)).arrayBuffer();
              const digest = hex(new Uint8Array(await crypto.subtle.digest('SHA-256', block)));
              if (settled) return;
              if (result.hashes?.[begin/blockSize] !== digest) {
                socket.send('cancel');
                return end(new Error('文件内容已变化，已丢弃断点，请重新选择文件'));
              }
              onProgress?.(Math.min(count, begin + blockSize));
            }
            offset = count;
          }
          if (!Number.isInteger(count) || count < acknowledged || count > offset || finishing) {
            return end(new Error('上传响应异常，请刷新目录'));
          }
          timeout();
          acknowledged = count;
          onProgress?.(count);
          if (settled) return;
          if (count === file.size) {
            finishing = true;
            socket.send('finish');
            return;
          }
          while (offset < file.size && offset - acknowledged < windowSize) {
            const next = Math.min(offset + chunkSize, file.size);
            socket.send(file.slice(offset, next));
            offset = next;
          }
        } catch {
          end(new Error('无法发送文件，请检查连接后重试'));
        }
      };
    });
  }
  return {send};
})();
