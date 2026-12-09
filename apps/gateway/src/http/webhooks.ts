import type { Hono } from 'hono';
import {
  buildWeComTemplateCard,
  WXBizMsgCrypt,
  type WeComAdapter,
  type WXBizMsgCryptConfig
} from '@group-agent/adapter-wecom';
import {
  verifyDingTalkSignature,
  type DingTalkAdapter,
  type DingTalkCardCallbackPayload,
  type DingTalkRobotWebhookPayload
} from '@group-agent/adapter-dingtalk';

export interface WebhookRoutesConfig {
  wecom?: {
    adapter: WeComAdapter;
    crypt?: WXBizMsgCryptConfig;
  };
  dingtalk?: {
    adapter: DingTalkAdapter;
    appSecret?: string;
    cardCallbackSecret?: string;
    maxSkewMs?: number;
  };
}

/**
 * Mounts production HTTP webhook endpoints for Enterprise WeChat (WeCom) and DingTalk:
 * - GET  /webhooks/wecom         : WXBizMsgCrypt URL verification handshake (returns decrypted echostr)
 * - POST /webhooks/wecom         : WXBizMsgCrypt signature verification + AES-256-CBC decryption + XML dispatch
 * - POST /webhooks/dingtalk/robot: HMAC-SHA256 signature & anti-replay verification + Robot message callback
 * - POST /webhooks/dingtalk/card : HMAC-SHA256 signature & anti-replay verification + Interactive Card callback
 */
export function mountWebhookRoutes(app: Hono, cfg: WebhookRoutesConfig): void {
  // ==========================================================================
  // 1. Enterprise WeChat (WeCom) WXBizMsgCrypt Webhook Routes
  // ==========================================================================
  if (cfg.wecom) {
    const { adapter } = cfg.wecom;
    const crypt = cfg.wecom.crypt ? new WXBizMsgCrypt(cfg.wecom.crypt) : adapter.getCrypt();

    app.get('/webhooks/wecom', (c) => {
      if (!crypt) {
        return c.json({ ok: false, error: 'WECOM_CRYPT_NOT_CONFIGURED' }, 503);
      }
      const msgSignature = c.req.query('msg_signature') ?? '';
      const timestamp = c.req.query('timestamp') ?? '';
      const nonce = c.req.query('nonce') ?? '';
      const echostr = c.req.query('echostr') ?? '';

      const verified = crypt.verifyUrl({ msgSignature, timestamp, nonce, echostr });
      if (!verified.ok) {
        return c.json({ ok: false, error: verified.error }, 403);
      }
      return c.text(verified.plainEchoStr, 200);
    });

    app.post('/webhooks/wecom', async (c) => {
      if (!crypt) {
        return c.json({ ok: false, error: 'WECOM_CRYPT_NOT_CONFIGURED' }, 503);
      }
      const msgSignature = c.req.query('msg_signature') ?? '';
      const timestamp = c.req.query('timestamp') ?? '';
      const nonce = c.req.query('nonce') ?? '';
      const rawBody = await c.req.text();

      const decrypted = crypt.decryptXmlEnvelope({
        msgSignature,
        timestamp,
        nonce,
        xmlOrEncrypted: rawBody
      });
      if (!decrypted.ok) {
        return c.json({ ok: false, error: decrypted.error }, 403);
      }

      const { event, ack } = await adapter.ingestDecryptedXml(decrypted.plainXml);

      // Return structured JSON/text acknowledgement immediately (<3s WeCom deadline)
      if (event?.type === 'hitl.action_submitted') {
        return c.json(
          {
            errcode: 0,
            errmsg: 'ok',
            toast: ack?.toast,
            template_card: ack?.immediateCardUpdate
              ? buildWeComTemplateCard(ack.immediateCardUpdate)
              : undefined
          },
          200
        );
      }

      return c.text('success', 200);
    });
  }

  // ==========================================================================
  // 2. DingTalk HMAC-SHA256 Robot & Interactive Card Webhook Routes
  // ==========================================================================
  if (cfg.dingtalk) {
    const { adapter, maxSkewMs } = cfg.dingtalk;
    const robotSecret = cfg.dingtalk.appSecret ?? adapter.getAppSecret();
    const cardSecret = cfg.dingtalk.cardCallbackSecret ?? adapter.getCardCallbackSecret() ?? robotSecret;

    app.post('/webhooks/dingtalk/robot', async (c) => {
      if (!robotSecret) {
        return c.json({ ok: false, error: 'DINGTALK_SECRET_NOT_CONFIGURED' }, 503);
      }
      const timestamp = c.req.header('timestamp') ?? '';
      const sign = c.req.header('sign') ?? '';
      const check = verifyDingTalkSignature({
        appSecret: robotSecret,
        timestamp,
        sign,
        maxSkewMs
      });
      if (!check.ok) {
        return c.json({ ok: false, error: check.error }, 401);
      }

      const payload = (await c.req.json().catch(() => null)) as DingTalkRobotWebhookPayload | null;
      if (!payload || !payload.msgId || !payload.conversationId) {
        return c.json({ ok: false, error: 'INVALID_ROBOT_PAYLOAD' }, 400);
      }

      await adapter.ingestRobotCallback(payload);
      return c.json({ errcode: 0, errmsg: 'ok' }, 200);
    });

    app.post('/webhooks/dingtalk/card', async (c) => {
      if (!cardSecret) {
        return c.json({ ok: false, error: 'DINGTALK_CARD_SECRET_NOT_CONFIGURED' }, 503);
      }
      const timestamp = c.req.header('timestamp') ?? '';
      const sign = c.req.header('sign') ?? '';
      const check = verifyDingTalkSignature({
        appSecret: cardSecret,
        timestamp,
        sign,
        maxSkewMs
      });
      if (!check.ok) {
        return c.json({ ok: false, error: check.error }, 401);
      }

      const payload = (await c.req.json().catch(() => null)) as DingTalkCardCallbackPayload | null;
      if (!payload || !payload.outTrackId || !payload.userId) {
        return c.json({ ok: false, error: 'INVALID_CARD_PAYLOAD' }, 400);
      }

      const { cardResponse } = await adapter.ingestCardCallback(payload);
      return c.json(cardResponse, 200);
    });
  }
}
