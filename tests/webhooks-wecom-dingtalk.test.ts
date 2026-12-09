import crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  GroupBudgetLedger,
  HitlStateMachine,
  IdentityMapper,
  ImmutableAuditLogger,
  ToolPolicyGuard
} from '@group-agent/governance';
import { L1SlidingWindow, PolicyEnforcedMemoryStore } from '@group-agent/memory';
import { ArtifactVault, createBuiltinTools, ToolRegistry } from '@group-agent/tools';
import {
  GroupAgentOrchestrator,
  L1GatekeeperClassifier,
  TelemetryCollector
} from '@group-agent/engine';
import { WeComAdapter, WXBizMsgCrypt } from '@group-agent/adapter-wecom';
import {
  DingTalkAdapter,
  signDingTalkCallback,
  verifyDingTalkSignature
} from '@group-agent/adapter-dingtalk';
import { createGatewayHttpApp } from '../apps/gateway/src/http/server.js';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// 43-char valid Base64 AES key (decodes to 32 bytes when '=' appended)
const TEST_WECOM_TOKEN = 'wecom_verify_token_2026';
const TEST_WECOM_AES_KEY = Buffer.alloc(32, 0x42).toString('base64').slice(0, 43);
const TEST_WECOM_CORP_ID = 'ww_acme_corp_001';
const TEST_DINGTALK_SECRET = 'dt_app_secret_super_secure_2026';

function buildWeComEncryptedXmlEnvelope(crypt: WXBizMsgCrypt, plainXml: string, timestamp: string, nonce: string) {
  const encrypted = crypt.encrypt(plainXml);
  const sig = crypt.computeSignature(timestamp, nonce, encrypted);
  const xml = `<xml><ToUserName><![CDATA[${TEST_WECOM_CORP_ID}]]></ToUserName><Encrypt><![CDATA[${encrypted}]]></Encrypt><AgentID><![CDATA[1000002]]></AgentID></xml>`;
  return { xml, sig, encrypted };
}

function createWeComGatewayStack() {
  const auditLogger = new ImmutableAuditLogger();
  const budgetLedger = new GroupBudgetLedger();
  const memoryStore = new PolicyEnforcedMemoryStore();
  const l1Window = new L1SlidingWindow({ maxMessages: 20 });
  const artifactVault = new ArtifactVault();
  const createdTickets: Array<{ ticketId: string; project: string; summary: string; assignee: string; oboIdentity?: string }> = [];
  const toolRegistry = new ToolRegistry();
  for (const t of createBuiltinTools({ artifactVault, createdTickets })) toolRegistry.register(t);

  const hitl = new HitlStateMachine({
    hmacSecret: 'wecom-test-hmac',
    publicBaseUrl: 'https://agent.example.internal',
    auditLogger
  });

  const cryptCfg = {
    token: TEST_WECOM_TOKEN,
    encodingAESKey: TEST_WECOM_AES_KEY,
    corpId: TEST_WECOM_CORP_ID
  };

  const adapter = new WeComAdapter({
    tenantId: 'tnt_wecom',
    hasArchiveChannel: true,
    crypt: cryptCfg
  });

  const telemetry = new TelemetryCollector();
  const orchestrator = new GroupAgentOrchestrator({
    adapter,
    memoryStore,
    l1Window,
    budgetLedger,
    auditLogger,
    hitl,
    policyGuard: new ToolPolicyGuard(),
    toolRegistry,
    artifactVault,
    identityMapper: new IdentityMapper(),
    classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
    telemetry,
    debounceConfig: { directMentionIdleMs: 15, singleSenderIdleMs: 15 }
  });

  const app = createGatewayHttpApp({
    orchestrator,
    hitl,
    budgetLedger,
    auditLogger,
    telemetry,
    platform: 'wecom',
    webhooks: { wecom: { adapter, crypt: cryptCfg } }
  });

  return { app, adapter, orchestrator, hitl, auditLogger, createdTickets, crypt: new WXBizMsgCrypt(cryptCfg) };
}

function createDingTalkGatewayStack() {
  const auditLogger = new ImmutableAuditLogger();
  const budgetLedger = new GroupBudgetLedger();
  const memoryStore = new PolicyEnforcedMemoryStore();
  const l1Window = new L1SlidingWindow({ maxMessages: 20 });
  const artifactVault = new ArtifactVault();
  const createdTickets: Array<{ ticketId: string; project: string; summary: string; assignee: string; oboIdentity?: string }> = [];
  const toolRegistry = new ToolRegistry();
  for (const t of createBuiltinTools({ artifactVault, createdTickets })) toolRegistry.register(t);

  const hitl = new HitlStateMachine({
    hmacSecret: 'dt-test-hmac',
    publicBaseUrl: 'https://agent.example.internal',
    auditLogger
  });

  const adapter = new DingTalkAdapter({
    tenantId: 'tnt_dingtalk',
    appSecret: TEST_DINGTALK_SECRET,
    postMentionBackfillDelayMs: 0
  });

  const telemetry = new TelemetryCollector();
  const orchestrator = new GroupAgentOrchestrator({
    adapter,
    memoryStore,
    l1Window,
    budgetLedger,
    auditLogger,
    hitl,
    policyGuard: new ToolPolicyGuard(),
    toolRegistry,
    artifactVault,
    identityMapper: new IdentityMapper(),
    classifier: new L1GatekeeperClassifier({ mode: 'local_heuristic' }),
    telemetry,
    debounceConfig: { directMentionIdleMs: 15, singleSenderIdleMs: 15 }
  });

  const app = createGatewayHttpApp({
    orchestrator,
    hitl,
    budgetLedger,
    auditLogger,
    telemetry,
    platform: 'dingtalk',
    webhooks: { dingtalk: { adapter, appSecret: TEST_DINGTALK_SECRET } }
  });

  return { app, adapter, orchestrator, hitl, auditLogger, createdTickets };
}

describe('Enterprise WeChat (WeCom) WXBizMsgCrypt & HTTP Webhook Routes', () => {
  it('verifies WXBizMsgCrypt AES-256-CBC 32-byte PKCS#7 roundtrip, corpId check, and tampered signature rejection', () => {
    const crypt = new WXBizMsgCrypt({
      token: TEST_WECOM_TOKEN,
      encodingAESKey: TEST_WECOM_AES_KEY,
      corpId: TEST_WECOM_CORP_ID
    });

    // Test exact 32-byte boundary + multi-byte UTF-8 Chinese text
    const samples = ['echostr_12345', 'a'.repeat(32), '企业微信加密回调中文测试🚀' + 'x'.repeat(19)];
    for (const sample of samples) {
      const enc = crypt.encrypt(sample);
      const dec = crypt.decrypt(enc);
      expect(dec.message).toBe(sample);
      expect(dec.receiveId).toBe(TEST_WECOM_CORP_ID);
    }

    // Wrong corpId MUST throw receiveId mismatch
    const wrongCorpCrypt = new WXBizMsgCrypt({
      token: TEST_WECOM_TOKEN,
      encodingAESKey: TEST_WECOM_AES_KEY,
      corpId: 'ww_other_corp'
    });
    const enc = crypt.encrypt('secret');
    expect(() => wrongCorpCrypt.decrypt(enc)).toThrow(/WECOM_RECEIVE_ID_MISMATCH/);

    // Tampered signature rejected
    const sig = crypt.computeSignature('1700000000', 'nonce1', enc);
    expect(crypt.verifySignature(sig, '1700000000', 'nonce1', enc)).toBe(true);
    expect(crypt.verifySignature(sig, '1700000001', 'nonce1', enc)).toBe(false);
  });

  it('handles GET /webhooks/wecom URL verification handshake (200 decrypted echostr / 403 bad sig)', async () => {
    const { app, crypt, orchestrator } = createWeComGatewayStack();
    const ts = '1733730000';
    const nonce = 'rnd_9981';
    const plainEcho = 'wecom_handshake_echo_987654321';
    const encEcho = crypt.encrypt(plainEcho);
    const sig = crypt.computeSignature(ts, nonce, encEcho);

    const okRes = await app.request(
      `/webhooks/wecom?msg_signature=${encodeURIComponent(sig)}&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(encEcho)}`
    );
    expect(okRes.status).toBe(200);
    expect(await okRes.text()).toBe(plainEcho);

    const badRes = await app.request(
      `/webhooks/wecom?msg_signature=0000000000000000000000000000000000000000&timestamp=${ts}&nonce=${nonce}&echostr=${encodeURIComponent(encEcho)}`
    );
    expect(badRes.status).toBe(403);
    orchestrator.shutdown();
  });

  it('handles POST /webhooks/wecom encrypted group message -> HITL card -> template_card_event approval with ResponseCode', async () => {
    const { app, adapter, orchestrator, crypt, createdTickets, auditLogger } = createWeComGatewayStack();
    const ts = String(Math.floor(Date.now() / 1000));
    const nonce = 'wc_n1';

    // 1. Encrypted group @助手 message asking to create Jira ticket
    const msgXml = `<xml>
      <ToUserName><![CDATA[${TEST_WECOM_CORP_ID}]]></ToUserName>
      <FromUserName><![CDATA[u_zhang]]></FromUserName>
      <CreateTime>${ts}</CreateTime>
      <MsgType><![CDATA[text]]></MsgType>
      <Content><![CDATA[@助手 帮我建单：企微渠道支付回调超时告警]]></Content>
      <MsgId>wc_m_1001</MsgId>
      <ChatId><![CDATA[wc_grp_dev]]></ChatId>
    </xml>`;
    const env1 = buildWeComEncryptedXmlEnvelope(crypt, msgXml, ts, nonce);

    const res1 = await app.request(`/webhooks/wecom?msg_signature=${env1.sig}&timestamp=${ts}&nonce=${nonce}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/xml' },
      body: env1.xml
    });
    expect(res1.status).toBe(200);
    expect(await res1.text()).toBe('success');
    await sleep(60);

    expect(adapter.sentCards).toHaveLength(1);
    const card = adapter.sentCards[0]!.card;
    expect(card.status).toBe('PENDING_APPROVAL');

    // 2. Unauthorized user clicks template card button -> rejected with warning toast
    const unauthXml = `<xml>
      <ToUserName><![CDATA[${TEST_WECOM_CORP_ID}]]></ToUserName>
      <FromUserName><![CDATA[u_intruder]]></FromUserName>
      <CreateTime>${ts}</CreateTime>
      <MsgType><![CDATA[event]]></MsgType>
      <Event><![CDATA[template_card_event]]></Event>
      <EventKey><![CDATA[approve:${card.actionId}]]></EventKey>
      <ResponseCode><![CDATA[rc_unauth_1]]></ResponseCode>
      <ChatId><![CDATA[wc_grp_dev]]></ChatId>
    </xml>`;
    const env2 = buildWeComEncryptedXmlEnvelope(crypt, unauthXml, ts, 'wc_n2');
    const res2 = await app.request(`/webhooks/wecom?msg_signature=${env2.sig}&timestamp=${ts}&nonce=wc_n2`, {
      method: 'POST',
      body: env2.xml
    });
    expect(res2.status).toBe(200);
    const json2 = (await res2.json()) as { toast?: { type: string; message: string } };
    expect(json2.toast?.type).toBe('warning');
    expect(json2.toast?.message).toContain('无权操作');
    expect(createdTickets).toHaveLength(0);

    // 3. Authorized admin (u_admin) approves via template_card_event -> executes Jira ticket & updates card via ResponseCode
    const authXml = `<xml>
      <ToUserName><![CDATA[${TEST_WECOM_CORP_ID}]]></ToUserName>
      <FromUserName><![CDATA[u_admin]]></FromUserName>
      <CreateTime>${ts}</CreateTime>
      <MsgType><![CDATA[event]]></MsgType>
      <Event><![CDATA[template_card_event]]></Event>
      <EventKey><![CDATA[approve:${card.actionId}]]></EventKey>
      <ResponseCode><![CDATA[rc_auth_2]]></ResponseCode>
      <ChatId><![CDATA[wc_grp_dev]]></ChatId>
    </xml>`;
    const env3 = buildWeComEncryptedXmlEnvelope(crypt, authXml, ts, 'wc_n3');
    const res3 = await app.request(`/webhooks/wecom?msg_signature=${env3.sig}&timestamp=${ts}&nonce=wc_n3`, {
      method: 'POST',
      body: env3.xml
    });
    expect(res3.status).toBe(200);
    expect(createdTickets).toHaveLength(1);
    expect(createdTickets[0]?.oboIdentity).toBe('u_admin@acme.internal');
    expect(adapter.cardUpdates).toHaveLength(1);
    expect(adapter.cardUpdates[0]?.interactionToken).toBe('rc_auth_2');
    expect(adapter.cardUpdates[0]?.card.status).toBe('SUCCEEDED');
    expect(auditLogger.verifyChain().valid).toBe(true);

    orchestrator.shutdown();
  });
});

describe('DingTalk HMAC-SHA256 Robot & Interactive Card Webhook Routes', () => {
  it('enforces HMAC-SHA256 signature and 1-hour anti-replay timestamp window', () => {
    const now = Date.now();
    const tsValid = String(now);
    const sigValid = signDingTalkCallback(tsValid, TEST_DINGTALK_SECRET);

    expect(
      verifyDingTalkSignature({
        appSecret: TEST_DINGTALK_SECRET,
        timestamp: tsValid,
        sign: sigValid,
        nowMs: now
      }).ok
    ).toBe(true);

    // Expired (> 1 hour)
    const tsOld = String(now - 3_700_000);
    const sigOld = signDingTalkCallback(tsOld, TEST_DINGTALK_SECRET);
    const expiredRes = verifyDingTalkSignature({
      appSecret: TEST_DINGTALK_SECRET,
      timestamp: tsOld,
      sign: sigOld,
      nowMs: now
    });
    expect(expiredRes.ok).toBe(false);
    if (!expiredRes.ok) expect(expiredRes.error).toBe('TIMESTAMP_EXPIRED');

    // Wrong signature
    const badRes = verifyDingTalkSignature({
      appSecret: TEST_DINGTALK_SECRET,
      timestamp: tsValid,
      sign: crypto.randomBytes(32).toString('base64'),
      nowMs: now
    });
    expect(badRes.ok).toBe(false);
    if (!badRes.ok) expect(badRes.error).toBe('INVALID_SIGNATURE');
  });

  it('rejects unsigned/tampered DingTalk webhooks with 401 and executes full robot -> HITL card approval flow', async () => {
    const { app, adapter, orchestrator, createdTickets, auditLogger } = createDingTalkGatewayStack();
    const now = Date.now();
    const ts = String(now);
    const sign = signDingTalkCallback(ts, TEST_DINGTALK_SECRET);

    // 1. Missing or invalid signature returns 401
    const unauth = await app.request('/webhooks/dingtalk/robot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', timestamp: ts, sign: 'invalid_sig' },
      body: JSON.stringify({ msgId: 'dt_bad', conversationId: 'cid_1', msgtype: 'text', text: { content: 'hi' } })
    });
    expect(unauth.status).toBe(401);

    // 2. Valid signed robot callback with @Bot mention -> triggers Jira HITL card
    const robotRes = await app.request('/webhooks/dingtalk/robot', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', timestamp: ts, sign },
      body: JSON.stringify({
        msgId: 'dt_m_2001',
        createAt: now,
        conversationId: 'cid_dev_group',
        conversationType: '2',
        senderStaffId: 'u_zhang',
        senderNick: '张工',
        chatbotUserId: 'dt_bot_1',
        isInAtList: true,
        msgtype: 'text',
        text: { content: '帮我建单：钉钉网关超时排查' },
        sessionWebhook: 'https://oapi.dingtalk.com/robot/sendBySession?session=abc'
      })
    });
    expect(robotRes.status).toBe(200);
    await sleep(60);

    expect(adapter.getSessionWebhook('cid_dev_group')).toContain('sendBySession');
    expect(adapter.sentCards).toHaveLength(1);
    const card = adapter.sentCards[0]!.card;

    // 3. Unauthorized user clicks DingTalk interactive card -> returns warning toast synchronously
    const unauthCardRes = await app.request('/webhooks/dingtalk/card', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', timestamp: ts, sign },
      body: JSON.stringify({
        outTrackId: `dt_card_${card.actionId}`,
        userId: 'u_intruder',
        conversationId: 'cid_dev_group',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['approve_btn'],
            params: { actionId: card.actionId, op: 'approve' }
          }
        })
      })
    });
    expect(unauthCardRes.status).toBe(200);
    const unauthJson = (await unauthCardRes.json()) as { toast?: { type: string; message: string } };
    expect(unauthJson.toast?.type).toBe('warning');
    expect(createdTickets).toHaveLength(0);

    // 4. Authorized admin clicks DingTalk interactive card -> executes ticket & returns updated AI Card
    const authCardRes = await app.request('/webhooks/dingtalk/card', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', timestamp: ts, sign },
      body: JSON.stringify({
        outTrackId: `dt_card_${card.actionId}`,
        userId: 'u_admin',
        conversationId: 'cid_dev_group',
        content: JSON.stringify({
          cardPrivateData: {
            actionIds: ['approve_btn'],
            params: { actionId: card.actionId, op: 'approve' }
          }
        })
      })
    });
    expect(authCardRes.status).toBe(200);
    const authJson = (await authCardRes.json()) as { cardData?: { cardParamMap?: { status?: string } } };
    expect(authJson.cardData?.cardParamMap?.status).toBe('EXECUTING');
    expect(createdTickets).toHaveLength(1);
    expect(createdTickets[0]?.oboIdentity).toBe('u_admin@acme.internal');
    expect(adapter.cardUpdates).toHaveLength(1);
    expect(adapter.cardUpdates[0]?.card.status).toBe('SUCCEEDED');
    expect(auditLogger.verifyChain().valid).toBe(true);

    orchestrator.shutdown();
  });
});
