(() => {
  'use strict';

  const roles = { main: '主控', engineer: '实验', writer: '写作', unattributed: '未归属' };
  const clients = { codex: 'Codex', claude: 'Claude Code', agy: 'Antigravity' };
  const statuses = { idle: '空闲', done: '已完成', starting: '启动中', blocked: '受阻', unknown: '未知',
    received: '已接收', prepared: '已准备', attempting: '尝试投递', submitted: '已提交', visible_notice: '已显示通知',
    partial: '部分记录', observed: '有记录' };
  const numbers = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });
  const ratios = new Intl.NumberFormat('zh-CN', { style: 'percent', maximumFractionDigits: 1 });
  const number = value => Number.isFinite(value) ? numbers.format(value) : '—';
  const ratio = value => Number.isFinite(value) ? ratios.format(value) : '—';
  const label = (dict, value) => Object.hasOwn(dict, value) ? dict[value] : value || '—';

  function node(tag, cls, ...children) {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    el.append(...children);
    return el;
  }

  const hint = text => node('span', 'ar-hint', text);
  const badge = (text, tone = '') => node('span', 'ar-badge ' + tone, text);
  const empty = (title, tip) => node('p', 'ar-empty', node('strong', '', title), hint(tip));

  function details(key, cls, header, fields) {
    const list = node('dl');
    for (const [title, value] of Object.entries(fields)) {
      if (value == null || value === '' || (Array.isArray(value) && !value.length)) continue;
      const content = typeof value === 'object' ? JSON.stringify(value, null, 2) : String(value);
      list.append(node('dt', '', title), node('dd', '', content));
    }
    const item = node('details', cls, node('summary', '', ...header), list);
    item.dataset.key = key;
    return item;
  }

  function roleCard(role) {
    const warn = role.pending_unknown || role.recorded_status === 'blocked';
    const state = role.pending_unknown ? '投递待核实' : label(statuses, role.recorded_status);
    const agent = label(clients, role.harness) + ' · ' + (role.requested_model || '原生设置');
    return details('role-' + role.id, 'ar-role', [
      node('span', 'ar-line', node('b', '', label(roles, role.id)), badge(state, warn ? 'ar-warning' : '')),
      node('span', 'ar-hint ar-trim', agent),
      node('span', 'ar-trim', role.task || '暂未记录任务')
    ], {
      角色: role.id, 客户端: agent, 记录状态: label(statuses, role.recorded_status),
      投递: label(statuses, role.delivery), 控制: role.automation_owned ? '自动' : '人工',
      任务: role.task, 写入范围: role.write_scope
    });
  }

  function taskRow(task) {
    const route = label(roles, task.worker_role || '外部') + ' → ' + label(roles, task.owner_role);
    const latest = task.reports?.at(-1);
    const info = node('span', 'ar-line', badge(task.active ? '等待中' : '等待结束', task.active ? 'ar-active' : ''),
      node('b', '', route), hint(task.id));
    if (task.pending_unknown) info.append(badge('投递待核实', 'ar-warning'));
    if (latest) info.append(hint(task.reports.length + ' 条回报'));
    const header = [info, node('span', 'ar-trim', task.wait_for || '未记录等待内容')];
    if (latest?.message) header.push(node('span', 'ar-hint ar-trim', '最新回报 · ' + latest.message));
    return details('task-' + task.id, 'ar-task', header, {
      所等结果: task.wait_for, 最新回报: latest?.message, 回报时间: latest?.time, 回报结果: latest?.outcome,
      下一已授权动作: task.next_authorized, 状态入口: task.query, 投递状态: label(statuses, task.delivery),
      成果: task.deliverables, 原任务记录: task.record, 验收凭据: task.receipt, 回报记录: task.reports
    });
  }

  function board(data, previous) {
    const project = data.project?.path || data.project?.name || '';
    const panel = node('div', 'ar-panel');
    panel.dataset.project = project;
    const tasks = [...(data.tasks ?? [])].sort((a, b) =>
      Number(b.active) - Number(a.active) || Number(b.pending_unknown) - Number(a.pending_unknown));
    const heading = (data.project?.name || '项目') + ' · 显示最近保存的记录，在线状态请查看终端';
    panel.append(hint(heading));
    const roles = data.roles || [];
    const counts = [
      ['角色已完成', roles.filter(r => r.recorded_status === 'done').length, roles.length],
      ['任务已回报', tasks.filter(t => t.reports?.length).length, tasks.length],
      ['任务等待中', tasks.filter(t => t.active).length, tasks.length],
      ['角色需关注', roles.filter(r => r.pending_unknown || r.recorded_status === 'blocked').length, roles.length]
    ];
    if (tasks.length || roles.length) {
      const summary = node('div', 'ar-stats');
      for (const [title, count, total] of counts) {
        const bar = node('progress');
        bar.max = total || 1;
        bar.value = count;
        bar.setAttribute('aria-label', title);
        summary.append(node('div', '', hint(title), node('strong', '', total ? count + ' / ' + total : '—'), bar));
      }
      panel.append(summary);
    }
    if (data.roles?.length) panel.append(node('div', 'ar-roles', ...data.roles.map(roleCard)));
    const filters = node('div', 'ar-line', node('h3', '', '协作任务'));
    panel.append(filters);
    if (tasks.length) {
      const rows = tasks.map(taskRow);
      const list = node('div', 'ar-list', ...rows);
      const groups = [
        ['全部', () => true], ['等待中', task => task.active],
        ['投递待核实', task => task.pending_unknown], ['等待结束', task => !task.active]
      ];
      const choose = index => {
        panel.dataset.filter = index;
        rows.forEach((row, i) => { row.hidden = !groups[index][1](tasks[i]); });
        buttons.forEach((button, i) => button.setAttribute('aria-pressed', String(i === index)));
      };
      const buttons = groups.map(([name, test], i) => {
        const count = tasks.filter(test).length;
        const button = node('button', 'ar-filter', name + ' ' + count);
        button.type = 'button';
        button.disabled = !count;
        button.addEventListener('click', () => choose(i));
        filters.append(button);
        return button;
      });
      const saved = previous?.dataset.project === project ? Number(previous.dataset.filter) : 0;
      choose(buttons[saved]?.disabled === false ? saved : 0);
      panel.append(list, hint('回报仅表示已收到消息。验收结果请查看原任务记录。'));
    } else {
      panel.append(empty('尚无任务记录', '在主控终端分派协作任务后，可以在这里跟进等待和回报。'));
    }
    const warnings = data.warnings?.length;
    panel.append(details('board-sources', 'ar-meta', [
      '收件器和数据来源', warnings ? badge(warnings + ' 条提醒', 'ar-warning') : ''
    ], { 收件器: data.receiver, 警告: data.warnings, 数据来源: data.sources, 生成时间: data.generated_at }));
    return panel;
  }

  const metrics = { requests: '请求次数', input_tokens: '输入 Token', output_tokens: '输出 Token', equivalent_tokens: '等效 Token' };
  // A null metric may still have an explicitly observed subtotal. Missing is never zero.
  const known = (row, metric) => row[metric] ?? row.observed?.[metric];
  const hasData = row => Object.keys(metrics).some(metric => Number.isFinite(known(row, metric)));

  function metricFields(row) {
    const fields = { 记录状态: label(statuses, row.status), 会话数: number(row.session_count) };
    for (const [metric, title] of Object.entries({ ...metrics, raw_input_tokens: '原始输入', cache_read_tokens: '缓存读取', cache_write_tokens: '缓存写入' })) {
      fields[title] = row[metric] == null && Number.isFinite(known(row, metric))
        ? number(known(row, metric)) + '（已知部分）' : number(row[metric]);
    }
    return fields;
  }

  function usageRow(client, role, row) {
    const name = label(roles, role);
    const bar = node('span', 'ar-bar');
    if (Number.isFinite(row.share)) {
      const meter = node('progress');
      meter.value = row.share;
      meter.setAttribute('aria-label', name + '在该客户端的等效 Token 占比');
      bar.append(meter);
    }
    return details('usage-' + JSON.stringify([client, role]), 'ar-usage', [
      node('b', '', name), bar, node('span', 'ar-value', ratio(row.share)),
      node('span', 'ar-units', number(known(row, 'equivalent_tokens')) + ' 等效 Token'),
      hint(number(known(row, 'requests')) + ' 次请求')
    ], { ...metricFields(row), 客户端内占比: ratio(row.share), 跨客户端占比: ratio(row.all_clients_share),
      原始记录: row });
  }

  function usage(data) {
    const { roles: entries = {}, clients: totals = {}, scan_note: note, range, weights, sources, diagnostics, ...meta } = data;
    const panel = node('div', 'ar-panel', hint('近 24 小时 · 本地观测值，仅供参考'));
    if (note) panel.append(node('p', 'ar-hint', note));
    const byClient = new Map(Object.keys(totals).map(id => [id, []]));
    for (const [role, entry] of Object.entries(entries)) {
      for (const [client, row] of Object.entries(entry.clients ?? {})) {
        if (!byClient.has(client)) byClient.set(client, []);
        byClient.get(client).push([role, row]);
      }
    }
    const observed = Object.values(totals).filter(hasData);
    if (observed.length) {
      const stats = node('div', 'ar-stats');
      for (const [metric, title] of Object.entries(metrics)) {
        const values = observed.map(row => known(row, metric)).filter(Number.isFinite);
        const sum = values.length ? values.reduce((a, b) => a + b) : null;
        stats.append(node('div', '', hint(title), node('strong', '', number(sum))));
      }
      panel.append(stats);
    } else if (![...byClient.values()].some(rows => rows.some(([, row]) => hasData(row)))) {
      panel.append(empty('尚无可统计的用量', '角色在终端发起请求并产生本地用量日志后，这里会显示统计结果。'));
    }
    panel.append(hint('占比按各客户端的等效 Token 计算，汇总仅含已知用量。“—” 表示缺少数据。'));
    for (const [client, rows] of byClient) {
      const total = totals[client];
      if (!rows.length && (!total || !hasData(total))) continue;
      const title = node('h3', '', label(clients, client));
      const list = node('div', 'ar-list');
      if (total) {
        list.append(details('client-' + client, 'ar-client', [
          title, hint(number(known(total, 'equivalent_tokens')) + ' 等效 Token'),
          badge(label(statuses, total.status), total.status === 'partial' ? 'ar-warning' : '')
        ], { ...metricFields(total), 原始记录: total }));
      } else list.append(title);
      rows.sort((a, b) => (b[1].share ?? -1) - (a[1].share ?? -1));
      for (const [role, row] of rows) list.append(usageRow(client, role, row));
      panel.append(list);
    }
    panel.append(details('usage-sources', 'ar-meta', ['统计范围、权重和诊断'], {
      统计范围: range, 权重: weights, 数据来源: sources, 诊断: diagnostics,
      其他记录: meta, 客户端汇总: totals
    }));
    return panel;
  }

  window.ArisRecords = {
    render(body, view, data) {
      const filterFocused = body.contains(document.activeElement) && document.activeElement.matches('.ar-filter');
      body.replaceChildren(view === 'usage' ? usage(data) : board(data, body.querySelector('.ar-panel')));
      if (filterFocused) body.querySelector('.ar-filter[aria-pressed="true"]')?.focus({ preventScroll: true });
    }
  };
})();
