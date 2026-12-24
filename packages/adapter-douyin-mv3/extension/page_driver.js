// Zero-Playwright Douyin Creator Center DOM Driver (FlowBridge-inspired unthrottled sleep + Semi controlled input)
(function initMutePilotDouyinDriver() {
  if (window.__MUTEPILOT_DOUYIN_DRIVER__) return;
  window.__MUTEPILOT_DOUYIN_DRIVER__ = true;

  // Unthrottled background-tab sleep via Web Audio clock fallback so Chrome tab freezing doesn't stall jitter
  function unthrottledSleep(ms) {
    return new Promise((resolve) => {
      const start = performance.now();
      const ch = new MessageChannel();
      const tick = () => {
        if (performance.now() - start >= ms) {
          resolve();
        } else {
          setTimeout(() => ch.port2.postMessage(0), Math.min(250, ms));
        }
      };
      ch.port1.onmessage = tick;
      ch.port2.postMessage(0);
    });
  }

  function detectRiskSignals() {
    const captchaEl = document.querySelector(
      '#captcha_container, .secsdk-captcha-drag-icon, iframe[src*="verifycenter"], [class*="captcha-verify"]'
    );
    const loginBtn = document.querySelector(
      '[class*="login-button"], [href*="/creator-micro/login"]'
    );
    return {
      captchaDetected: Boolean(captchaEl),
      authExpired: Boolean(loginBtn) || location.pathname.includes('/login'),
      pageUrl: location.href
    };
  }

  function sampleVisibleComments() {
    const health = detectRiskSignals();
    if (health.captchaDetected || health.authExpired) {
      return { ...health, comments: [] };
    }

    const cards = Array.from(
      document.querySelectorAll('[data-comment-id], [class*="comment-item"], [class*="CommentItem"]')
    ).slice(0, 20);

    const comments = [];
    for (const card of cards) {
      const commentId = card.getAttribute('data-comment-id') || undefined;
      const authorEl = card.querySelector('[class*="user-name"], [class*="author-name"], [class*="nickname"]');
      const textEl = card.querySelector('[class*="comment-content"], [class*="comment-text"], [class*="content-text"]');
      const videoEl = card.querySelector('[class*="video-title"], [class*="aweme-title"]');
      const rawText = (textEl ? textEl.textContent : '')?.trim() || '';
      const authorName = (authorEl ? authorEl.textContent : '')?.trim() || '抖音网友';
      const authorUid = authorEl?.getAttribute('data-uid') || `dom_${authorName}`;
      const videoTitle = (videoEl ? videoEl.textContent : document.title)?.trim() || '未命名作品';
      const videoId = card.getAttribute('data-video-id') || 'aweme_default';

      if (!rawText) continue;
      comments.push({
        commentId,
        videoId,
        videoTitle,
        authorUid,
        authorName,
        rawText,
        likeCount: 0,
        capturedAt: Date.now()
      });
    }
    return { ...health, comments };
  }

  function setControlledEditableText(el, text) {
    el.focus();
    if (el.isContentEditable) {
      el.textContent = text;
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      return;
    }
    const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  async function dispatchApprovedReply(job) {
    const health = detectRiskSignals();
    if (health.captchaDetected || health.authExpired) return { ok: false, reason: 'RISK_SIGNAL' };

    await unthrottledSleep(Math.min(job.jitterDelayMs || 18000, 65000));

    const targetCard =
      document.querySelector(`[data-comment-id="${CSS.escape(job.commentId)}"]`) ||
      Array.from(document.querySelectorAll('[class*="comment-item"], [class*="CommentItem"]'))[0];
    if (!targetCard) return { ok: false, reason: 'COMMENT_DOM_NOT_FOUND' };

    const replyTrigger = Array.from(targetCard.querySelectorAll('button, span, div')).find(
      (n) => n.textContent && n.textContent.trim() === '回复'
    );
    if (replyTrigger) replyTrigger.click();
    await unthrottledSleep(600 + Math.floor(Math.random() * 500));

    const editor =
      targetCard.querySelector('textarea, [contenteditable="true"].semi-input-textarea, [contenteditable="true"]') ||
      document.querySelector('[class*="reply-box"] textarea, [class*="reply-box"] [contenteditable="true"]');
    if (!editor) return { ok: false, reason: 'EDITOR_NOT_FOUND' };

    setControlledEditableText(editor, job.approvedReply);
    await unthrottledSleep(800 + Math.floor(Math.random() * 700));

    const sendBtn = Array.from(document.querySelectorAll('button')).find(
      (b) => b.textContent && /^(发送|发布)$/.test(b.textContent.trim()) && !b.disabled
    );
    if (!sendBtn) return { ok: false, reason: 'SEND_BUTTON_NOT_FOUND' };
    sendBtn.click();
    await unthrottledSleep(1200);
    return { ok: true };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'MP_DOUYIN_SAMPLE_COMMENTS') {
      sendResponse(sampleVisibleComments());
      return false;
    }
    if (msg?.type === 'MP_DOUYIN_DISPATCH_REPLY') {
      dispatchApprovedReply(msg.job).then(sendResponse);
      return true;
    }
    return false;
  });
})();
