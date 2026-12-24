// MutePilot Douyin MV3 Service Worker (Zero-Playwright, 15-min jittered alarm + 6-digit short-code pairing)
const DAEMON_BASE = 'http://127.0.0.1:18766';
const PATROL_ALARM = 'mutepilot_douyin_patrol_15m';

async function getStoredToken() {
  const data = await chrome.storage.local.get(['extensionToken']);
  return data.extensionToken || null;
}

async function scheduleNextPatrol() {
  const jitterMinutes = 15 + (Math.random() * 3 - 1.5); // 13.5 .. 16.5 min human jitter
  await chrome.alarms.create(PATROL_ALARM, { delayInMinutes: jitterMinutes });
}

chrome.runtime.onInstalled.addListener(() => {
  scheduleNextPatrol();
});

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== PATROL_ALARM) return;
  await runPatrolCycle();
  await scheduleNextPatrol();
});

async function daemonFetch(path, method = 'GET', body) {
  const token = await getStoredToken();
  if (!token) return null;
  const res = await fetch(`${DAEMON_BASE}${path}`, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: body ? JSON.stringify(body) : undefined
  });
  return res.json();
}

async function runPatrolCycle() {
  const tabs = await chrome.tabs.query({ url: 'https://creator.douyin.com/*' });
  const targetTab = tabs[0];
  if (!targetTab || !targetTab.id) return;

  const snap = await chrome.tabs.sendMessage(targetTab.id, { type: 'MP_DOUYIN_SAMPLE_COMMENTS' });
  if (!snap) return;

  const hb = await daemonFetch('/api/patrol/heartbeat', 'POST', {
    captchaDetected: Boolean(snap.captchaDetected),
    authExpired: Boolean(snap.authExpired),
    pageUrl: snap.pageUrl
  });
  if (!hb || !hb.ok || hb.circuit?.state !== 'ACTIVE') return;

  if (Array.isArray(snap.comments) && snap.comments.length > 0) {
    await daemonFetch('/api/patrol/ingest', 'POST', { comments: snap.comments });
  }

  if (hb.dryRun) return;

  const pulled = await daemonFetch('/api/patrol/pull-jobs', 'POST', {});
  if (!pulled || !Array.isArray(pulled.jobs)) return;

  for (const job of pulled.jobs) {
    const execRes = await chrome.tabs.sendMessage(targetTab.id, {
      type: 'MP_DOUYIN_DISPATCH_REPLY',
      job
    });
    await daemonFetch('/api/patrol/ack', 'POST', {
      job,
      outcome: execRes && execRes.ok ? 'SENT' : 'SEND_FAILED'
    });
    if (!execRes || !execRes.ok) break;
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'MP_DOUYIN_TRIGGER_PATROL_NOW') {
    runPatrolCycle()
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});

