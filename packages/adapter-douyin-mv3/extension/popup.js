// MutePilot Douyin MV3 Popup Controller (Safe textContent-only rendering for untrusted DOM comments)
const DAEMON_BASE = 'http://127.0.0.1:18766';

const els = {
  modeBadge: document.getElementById('modeBadge'),
  pairSection: document.getElementById('pairSection'),
  dashSection: document.getElementById('dashSection'),
  logSection: document.getElementById('logSection'),
  codeInput: document.getElementById('codeInput'),
  pairBtn: document.getElementById('pairBtn'),
  pairMsg: document.getElementById('pairMsg'),
  kpi15m: document.getElementById('kpi15m'),
  kpi24h: document.getElementById('kpi24h'),
  kpiT3: document.getElementById('kpiT3'),
  patrolNowBtn: document.getElementById('patrolNowBtn'),
  refreshBtn: document.getElementById('refreshBtn'),
  unpairBtn: document.getElementById('unpairBtn'),
  circuitMsg: document.getElementById('circuitMsg'),
  totalProcessed: document.getElementById('totalProcessed'),
  logList: document.getElementById('logList')
};

async function getToken() {
  const stored = await chrome.storage.local.get(['extensionToken']);
  return stored.extensionToken || null;
}

async function setToken(token) {
  if (token) {
    await chrome.storage.local.set({ extensionToken: token });
  } else {
    await chrome.storage.local.remove(['extensionToken']);
  }
}

function setBadge(text, variant) {
  els.modeBadge.textContent = text;
  els.modeBadge.className = `badge badge--${variant}`;
}

function formatTime(ts) {
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function badgeVariantForDecision(decision) {
  if (decision === 'SENT') return 'live';
  if (decision === 'DRY_RUN' || decision === 'QUEUED' || decision === 'HITL') return 'shadow';
  if (decision === 'BLOCKED' || decision === 'SEND_FAILED') return 'err';
  return 'muted';
}

function renderEntries(entries) {
  els.logList.replaceChildren();
  if (!Array.isArray(entries) || entries.length === 0) {
    const empty = document.createElement('li');
    empty.className = 'log-item';
    const msg = document.createElement('span');
    msg.className = 'log-reason';
    msg.textContent = '暂无守评记录，打开抖音创作者中心评论页后点击「立即巡检当前页」。';
    empty.appendChild(msg);
    els.logList.appendChild(empty);
    return;
  }

  for (const item of entries) {
    const li = document.createElement('li');
    li.className = 'log-item';

    const top = document.createElement('div');
    top.className = 'log-top';

    const tag = document.createElement('span');
    tag.className = `badge badge--${badgeVariantForDecision(item.decision)}`;
    tag.textContent = `${item.decision} · ${item.riskTier}`;

    const meta = document.createElement('span');
    meta.className = 'sub';
    meta.textContent = `${item.videoId} · ${formatTime(item.createdAt)}`;

    top.appendChild(tag);
    top.appendChild(meta);
    li.appendChild(top);

    if (item.replyText) {
      const reply = document.createElement('div');
      reply.className = 'log-reply';
      reply.textContent = `拟回：${item.replyText}`;
      li.appendChild(reply);
    }

    const reason = document.createElement('div');
    reason.className = 'log-reason';
    reason.textContent = item.reason || '';
    li.appendChild(reason);

    els.logList.appendChild(li);
  }
}

async function refreshDashboard() {
  const token = await getToken();
  if (!token) {
    els.pairSection.classList.remove('hidden');
    els.dashSection.classList.add('hidden');
    els.logSection.classList.add('hidden');
    setBadge('未配对', 'muted');
    return;
  }

  try {
    const res = await fetch(`${DAEMON_BASE}/api/patrol/recent?limit=15`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.status === 401) {
      await setToken(null);
      els.pairMsg.textContent = '配对令牌已失效（守护进程已重启），请重新输入 6 位短码。';
      await refreshDashboard();
      return;
    }
    const data = await res.json();
    if (!data.ok) throw new Error(data.error || '拉取状态失败');

    els.pairSection.classList.add('hidden');
    els.dashSection.classList.remove('hidden');
    els.logSection.classList.remove('hidden');

    const circuit = data.stats?.circuit;
    if (circuit?.state !== 'ACTIVE') {
      setBadge(`熔断 · ${circuit?.state}`, 'err');
      els.circuitMsg.textContent = circuit?.reason || '当前处于安全熔断状态';
    } else if (data.dryRun) {
      setBadge('影子模式 DRY_RUN', 'shadow');
      els.circuitMsg.textContent = '影子试跑中：正常执行 L0/L1 分诊与红队拦截，不触发网页点击发送。';
    } else {
      setBadge('实发模式 LIVE', 'live');
      els.circuitMsg.textContent = '自动回评运行中（受 5条/15m 与一次性 HMAC 回执保护）。';
    }

    els.kpi15m.textContent = String(data.stats?.replies15m ?? 0);
    els.kpi24h.textContent = String(data.stats?.replies24h ?? 0);
    els.kpiT3.textContent = String(data.stats?.t3Blocked15m ?? 0);
    els.totalProcessed.textContent = `共 ${data.stats?.totalProcessed ?? 0} 条`;
    renderEntries(data.entries || []);
  } catch {
    setBadge('守护进程离线', 'err');
    els.pairSection.classList.add('hidden');
    els.dashSection.classList.remove('hidden');
    els.logSection.classList.add('hidden');
    els.circuitMsg.textContent = '无法连接 127.0.0.1:18766，请先在仓库运行 pnpm start:douyin-daemon。';
  }
}

els.pairBtn.addEventListener('click', async () => {
  const code = (els.codeInput.value || '').trim();
  if (!/^\d{6}$/.test(code)) {
    els.pairMsg.textContent = '请输入 6 位纯数字配对短码。';
    return;
  }
  els.pairBtn.disabled = true;
  try {
    const res = await fetch(`${DAEMON_BASE}/api/pair/claim`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code })
    });
    const data = await res.json();
    if (!res.ok || !data.ok || !data.extensionToken) {
      els.pairMsg.textContent = '短码无效或已过期，请核对守护进程终端输出的最新 6 位短码。';
      return;
    }
    await setToken(data.extensionToken);
    els.codeInput.value = '';
    await refreshDashboard();
  } catch {
    els.pairMsg.textContent = '连接 127.0.0.1:18766 失败，请确认守护进程已启动。';
  } finally {
    els.pairBtn.disabled = false;
  }
});

els.patrolNowBtn.addEventListener('click', async () => {
  els.patrolNowBtn.disabled = true;
  els.circuitMsg.textContent = '正在采样当前抖音创作者后台评论页...';
  try {
    await chrome.runtime.sendMessage({ type: 'MP_DOUYIN_TRIGGER_PATROL_NOW' });
    await refreshDashboard();
  } finally {
    els.patrolNowBtn.disabled = false;
  }
});

els.refreshBtn.addEventListener('click', () => {
  void refreshDashboard();
});

els.unpairBtn.addEventListener('click', async () => {
  await setToken(null);
  await refreshDashboard();
});

void refreshDashboard();
