// Both workspaces use the same explicit choice. Esc and Cancel leave the session intact.
async function logoutChoice(trusted) {
  if (!trusted) return true;
  const dialog = document.createElement('dialog');
  dialog.id = 'logout-dialog';
  dialog.setAttribute('aria-labelledby', 'logout-title');
  dialog.innerHTML = `<form method="dialog">
    <h2 id="logout-title">退出登录</h2>
    <p>选择「仅退出」后，使用此浏览器的人仍可免输密码登录。共用电脑请忘记此设备。</p>
    <div class="dialog-actions">
      <button value="cancel" autofocus>取消</button>
      <button id="logout-keep" value="keep" class="primary">仅退出</button>
      <button id="logout-forget" value="forget" class="danger">退出并忘记此设备</button>
    </div>
  </form>`;
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.onclose = () => {
      dialog.remove();
      resolve(dialog.returnValue === 'forget' ? true : dialog.returnValue === 'keep' ? false : null);
    };
    dialog.showModal();
  });
}
