// tmux redraws the full viewport on attach and resize. Only inspect output
// following a local submission or an explicit shell integration command start.
window.WBTasks = (() => {
  'use strict';
  const descriptions = {
    busy:'任务运行中', idle:'终端已就绪', done:'任务已完成',
    error:'检测到执行错误或程序异常退出', waiting:'终端正在等待确认'
  };
  const approval = /(?:\[(?:y\/n|n\/y|yes\/no)\]|\((?:y\/n|yes\/no)\)|would you like to (?:run|proceed|allow|apply)|do you want to (?:allow|proceed|run)|requires? (?:your )?approval|press enter to (?:confirm|continue)|等待(?:你|用户)?确认|是否(?:允许|确认|继续|执行)|按回车(?:确认|继续))/i;
  const failure = /^(?:[✖×■!⚠•]\s*)?(?:(?:fatal|error|panic|uncaught exception)\s*[:：]|traceback \(most recent call last\)|[\w.]+(?:Error|Exception):|segmentation fault\b|aborted \(core dumped\)|killed$|(?:process|command|codex|claude).*?(?:failed|exited with (?:code|status) [1-9])|(?:程序|任务|命令|训练)(?:异常退出|执行失败|失败)|(?:bash|zsh): .*(?:not found|permission denied|没有那个文件))/i;
  const progress = /(?:esc|ctrl\+c) to (?:interrupt|cancel|stop)|[•◦✳✶]\s*(?:working|thinking|running|正在思考|正在执行)\b/i;
  const completed = /^(?:[─━✓✔•✻✳\s]+)?(?:worked for \d|(?:task|training|experiment) (?:completed|finished)\b|(?:任务|训练|实验)(?:已)?完成|(?:cooked|crunched|baked) for \d)/i;
  const prompt = /^(?:.*?[@:~\/\]]\S*\s*)?[$#%❯➜]$/;
  const aiPrompt = /^[›❯>](?: |$)/;
  const minimumDuration = 2000;

  // Keep the state as booleans/counts, never buffer command lines or output.
  function sample(term) {
    const buf = term.buffer.active;
    const row = buf.baseY + buf.cursorY;
    const state = {error:0,waiting:0,done:0,working:false,ai:false,shell:false};
    for (let i = Math.max(buf.baseY,row - 12); i <= row; i++) {
      const line = buf.getLine(i)?.translateToString(true).trim();
      if (!line) continue;
      if (i === row) state.shell = prompt.test(line);
      if (failure.test(line)) state.error++;
      if (completed.test(line)) state.done++;
      if (i >= row - 6) {
        if (approval.test(line)) state.waiting++;
        if (progress.test(line)) state.working = true;
        if (aiPrompt.test(line)) state.ai = true;
      }
    }
    return state;
  }

  function watch(term, _name, callback) {
    let state = 'idle', start = 0, timer = 0, baseline, working = false, idleSince = 0;
    let typed = false, disposed = false;
    function emit(next) {
      if (disposed || next === state) return;
      state = next;
      if (next !== 'busy') {
        clearTimeout(timer);
        timer = 0;
      }
      callback(next,descriptions[next]);
    }
    function begin() {
      if (state === 'busy') return;
      start = performance.now();
      working = false;
      idleSince = 0;
      baseline = sample(term);
      emit('busy');
    }
    function finish(explicit) {
      emit(explicit || performance.now() - start >= minimumDuration ? 'done' : 'idle');
    }
    function inspect() {
      timer = 0;
      if (disposed || state !== 'busy') return;
      const now = sample(term);
      if (now.error > baseline.error) return emit('error');
      if (now.waiting > baseline.waiting && !now.shell) return emit('waiting');
      if (now.working) {
        working = true;
        idleSince = 0;
      } else if (now.done > baseline.done) return finish(true);
      // Fast commands can round-trip between two renders, leaving the
      // same prompt visible even though the submitted command finished.
      else if (now.shell) return finish(false);
      else if (working && now.ai) {
        if (!idleSince) idleSince = performance.now();
        if (performance.now() - idleSince >= 1200) return finish(true);
        timer = setTimeout(inspect,1250);
      }
      baseline = now;
    }
    const listeners = [
      term.onData(input => {
        if (input === '\x03') {
          typed = false;
          emit('idle');
        } else if (input.startsWith('\x1b[200~')) {
          typed = true;
        } else if (input.startsWith('\x1b')) {
          if (input === '\x1b[A' || input === '\x1b[B') typed = true;
        } else if (/[\r\n]/.test(input)) {
          if (typed || state === 'waiting' || input.length > 1) begin();
          typed = false;
        } else if (input && input.charCodeAt(0) >= 32) typed = true;
      }),
      term.onWriteParsed(() => {
        if (state === 'busy' && !timer) timer = setTimeout(inspect,300);
      }),
      term.parser.registerOscHandler(133, payload => {
        const [event, code] = payload.split(';',2);
        if (event === 'C') begin();
        if (event === 'D' && state === 'busy') {
          if (Number(code) > 0) emit('error');
          else finish(true);
        }
        return false;
      })
    ];
    function dispose() {
      if (disposed) return;
      disposed = true;
      clearTimeout(timer);
      for (const listener of listeners) listener.dispose();
    }
    term.loadAddon({activate() {},dispose});
    return dispose;
  }
  return {watch};
})();
