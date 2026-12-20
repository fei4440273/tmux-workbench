// The two workspaces share one browser preference per numeric account ID.
window.WorkbenchTheme = (() => {
  const choices = {mint:'薄荷深夜', ocean:'深海蓝', dusk:'暮光紫', paper:'暖纸白'};
  const root = document.documentElement;
  const button = document.getElementById('theme-button');
  let storageKey = '', refresh;
  button.innerHTML = `<svg viewBox="0 0 24 24" aria-hidden="true">
    <path d="M12 3a9 9 0 1 0 0 18c2.3 0 3-1.9 1.8-3.5-1.1-1.5-.3-3.5 1.7-3.5H18c5.7 0 3.2-11-6-11Z"/>
    <path stroke-width="3" d="M7.2 11.1h.1m3.2-3.5h.1m4.9.3h.1"/></svg>
    <span>主题</span><small></small>`;

  const dialog = document.createElement('dialog');
  dialog.id = 'theme-dialog';
  dialog.setAttribute('aria-labelledby', 'theme-title');
  dialog.innerHTML = `<header>
      <h2 id="theme-title">选择主题</h2>
      <button type="button" class="icon" aria-label="关闭"><svg viewBox="0 0 24 24"><path d="m6 6 12 12M6 18 18 6"/></svg></button>
    </header>
    <div class="theme-options">${Object.entries(choices).map(([key, label]) => `
      <button type="button" data-theme-choice="${key}">
        <span class="theme-sample" data-theme="${key}" aria-hidden="true">
          <i></i><span><b>❯</b> tmux<br><em>✓</em> ready <i></i></span>
        </span>
        <span class="theme-label">${label}<svg viewBox="0 0 24 24"><path d="m5 12 4.5 4.5L19 7"/></svg></span>
      </button>`).join('')}
    </div>
    <p role="status"></p>`;
  document.body.append(dialog);
  const cards = dialog.querySelectorAll('[data-theme-choice]');
  const hint = dialog.querySelector('p');
  const info = '切换后立即生效，当前浏览器会记住此账号的选择。';
  const temporary = '浏览器已限制存储，主题仅在当前页面生效。';
  dialog.querySelector('header button').onclick = () => dialog.close();
  button.onclick = () => {
    dialog.showModal();
    dialog.querySelector('[aria-pressed=true]').focus();
  };

  function apply(key) {
    if (!Object.hasOwn(choices, key)) key = 'mint';
    // The dashboard transitions button colors on hover. Skip that fade when
    // replacing the entire palette, especially between light and dark.
    root.classList.add('theme-changing');
    root.dataset.theme = key;
    requestAnimationFrame(() => requestAnimationFrame(() => root.classList.remove('theme-changing')));
    button.querySelector('small').textContent = choices[key];
    button.title = '切换主题 · ' + choices[key];
    for (const card of cards) card.setAttribute('aria-pressed', String(card.dataset.themeChoice === key));
    refresh?.();
  }

  function activate(userId, onChange) {
    storageKey = userId ? 'tmux-theme-' + userId : '';
    refresh = onChange;
    button.hidden = !userId;
    if (!storageKey) {
      delete root.dataset.theme;
      return;
    }
    hint.textContent = info;
    let saved;
    try { saved = localStorage.getItem(storageKey); } catch { hint.textContent = temporary; }
    apply(saved);
  }

  for (const card of cards) card.onclick = () => {
    if (!storageKey) return;
    const key = card.dataset.themeChoice;
    apply(key);
    try { localStorage.setItem(storageKey, key); } catch { hint.textContent = temporary; }
  };
  window.addEventListener('storage', event => {
    if (storageKey && (event.key === storageKey || event.key === null)) apply(event.newValue);
  });

  function terminal() {
    const styles = getComputedStyle(root);
    const color = name => styles.getPropertyValue('--' + name).trim();
    const light = root.dataset.theme === 'paper';
    return {
      background: color('terminal'), foreground: color('ink'), cursor: color('mint'),
      cursorAccent: color('terminal'), selectionBackground: color('selection'), selectionForeground: color('ink'),
      black: light ? '#222626' : '#414960', brightBlack: color('dim'),
      white: light ? '#595b5a' : '#e2edf9', brightWhite: color('ink'),
      red: color('red'), brightRed: light ? '#ba3347' : '#ffb6b0',
      green: light ? '#217341' : '#8beeb5', brightGreen: light ? '#168058' : '#bdf7cb',
      yellow: color('gold'), brightYellow: light ? '#92500e' : '#ffdc99',
      blue: color('sky'), brightBlue: light ? '#2354bd' : '#b2ceff',
      magenta: light ? '#89419d' : '#e6acfb', brightMagenta: light ? '#a93482' : '#f4c3ff',
      cyan: light ? '#007475' : '#76dce6', brightCyan: light ? '#176882' : '#9cf4ff'
    };
  }
  return { activate, terminal };
})();
