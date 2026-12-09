import crypto from 'node:crypto';

export interface WXBizMsgCryptConfig {
  token: string;
  encodingAESKey: string;
  corpId: string;
}

const PKCS7_BLOCK_SIZE = 32;

function pkcs7Pad32(buf: Buffer): Buffer {
  let padLen = PKCS7_BLOCK_SIZE - (buf.length % PKCS7_BLOCK_SIZE);
  if (padLen === 0) padLen = PKCS7_BLOCK_SIZE;
  return Buffer.concat([buf, Buffer.alloc(padLen, padLen)]);
}

function pkcs7Unpad32(buf: Buffer): Buffer {
  if (buf.length === 0 || buf.length % PKCS7_BLOCK_SIZE !== 0) {
    throw new Error('INVALID_PKCS7_BLOCK_LENGTH');
  }
  const padLen = buf[buf.length - 1]!;
  if (padLen < 1 || padLen > PKCS7_BLOCK_SIZE || padLen > buf.length) {
    throw new Error('INVALID_PKCS7_PADDING');
  }
  for (let i = buf.length - padLen; i < buf.length; i++) {
    if (buf[i] !== padLen) {
      throw new Error('INVALID_PKCS7_PADDING_BYTES');
    }
  }
  return buf.subarray(0, buf.length - padLen);
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

/**
 * Standard Enterprise WeChat (WeCom) WXBizMsgCrypt implementation using Node.js native crypto:
 * - SHA-1 msg_signature over lexicographically sorted [token, timestamp, nonce, encrypt]
 * - AES-256-CBC with 32-byte PKCS#7 padding and IV = aesKey[0..16]
 * - Strict receiveId (corpId) validation on decryption
 */
export class WXBizMsgCrypt {
  private readonly token: string;
  private readonly corpId: string;
  private readonly aesKey: Buffer;
  private readonly iv: Buffer;

  constructor(cfg: WXBizMsgCryptConfig) {
    if (!cfg.token) throw new Error('WECOM_TOKEN_REQUIRED');
    if (!cfg.encodingAESKey || cfg.encodingAESKey.length !== 43) {
      throw new Error('WECOM_ENCODING_AES_KEY_MUST_BE_43_CHARS');
    }
    this.token = cfg.token;
    this.corpId = cfg.corpId;
    this.aesKey = Buffer.from(`${cfg.encodingAESKey}=`, 'base64');
    if (this.aesKey.length !== 32) {
      throw new Error('WECOM_AES_KEY_INVALID_BASE64');
    }
    this.iv = this.aesKey.subarray(0, 16);
  }

  computeSignature(timestamp: string, nonce: string, encryptedMsg: string): string {
    const raw = [this.token, timestamp, nonce, encryptedMsg].sort().join('');
    return crypto.createHash('sha1').update(raw, 'utf8').digest('hex');
  }

  verifySignature(
    msgSignature: string,
    timestamp: string,
    nonce: string,
    encryptedMsg: string
  ): boolean {
    if (!msgSignature || !timestamp || !nonce || !encryptedMsg) return false;
    const expected = this.computeSignature(timestamp, nonce, encryptedMsg);
    return timingSafeHexEqual(msgSignature.toLowerCase(), expected.toLowerCase());
  }

  encrypt(plainText: string, random16?: Buffer): string {
    const rand = random16 && random16.length === 16 ? random16 : crypto.randomBytes(16);
    const msgBuf = Buffer.from(plainText, 'utf8');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(msgBuf.length, 0);
    const corpBuf = Buffer.from(this.corpId, 'utf8');

    const padded = pkcs7Pad32(Buffer.concat([rand, lenBuf, msgBuf, corpBuf]));
    const cipher = crypto.createCipheriv('aes-256-cbc', this.aesKey, this.iv);
    cipher.setAutoPadding(false);
    const encrypted = Buffer.concat([cipher.update(padded), cipher.final()]);
    return encrypted.toString('base64');
  }

  decrypt(encryptedBase64: string): { message: string; receiveId: string } {
    const cipherBuf = Buffer.from(encryptedBase64, 'base64');
    if (cipherBuf.length === 0 || cipherBuf.length % 16 !== 0) {
      throw new Error('INVALID_CIPHERTEXT_LENGTH');
    }
    const decipher = crypto.createDecipheriv('aes-256-cbc', this.aesKey, this.iv);
    decipher.setAutoPadding(false);
    const decryptedPadded = Buffer.concat([decipher.update(cipherBuf), decipher.final()]);
    const plain = pkcs7Unpad32(decryptedPadded);

    if (plain.length < 20) {
      throw new Error('INVALID_WECOM_ENVELOPE');
    }
    const msgLen = plain.readUInt32BE(16);
    if (20 + msgLen > plain.length) {
      throw new Error('INVALID_WECOM_MESSAGE_LENGTH');
    }
    const message = plain.subarray(20, 20 + msgLen).toString('utf8');
    const receiveId = plain.subarray(20 + msgLen).toString('utf8');

    if (this.corpId && receiveId !== this.corpId) {
      throw new Error(`WECOM_RECEIVE_ID_MISMATCH: expected=${this.corpId}, got=${receiveId}`);
    }
    return { message, receiveId };
  }

  verifyUrl(params: {
    msgSignature: string;
    timestamp: string;
    nonce: string;
    echostr: string;
  }): { ok: true; plainEchoStr: string } | { ok: false; error: string } {
    if (!this.verifySignature(params.msgSignature, params.timestamp, params.nonce, params.echostr)) {
      return { ok: false, error: 'INVALID_SIGNATURE' };
    }
    try {
      const { message } = this.decrypt(params.echostr);
      return { ok: true, plainEchoStr: message };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'DECRYPT_FAILED' };
    }
  }

  decryptXmlEnvelope(params: {
    msgSignature: string;
    timestamp: string;
    nonce: string;
    xmlOrEncrypted: string;
  }): { ok: true; plainXml: string; encrypt: string } | { ok: false; error: string } {
    const encrypt = params.xmlOrEncrypted.trim().startsWith('<')
      ? extractXmlTag(params.xmlOrEncrypted, 'Encrypt')
      : params.xmlOrEncrypted.trim();

    if (!encrypt) {
      return { ok: false, error: 'MISSING_ENCRYPT_FIELD' };
    }
    if (!this.verifySignature(params.msgSignature, params.timestamp, params.nonce, encrypt)) {
      return { ok: false, error: 'INVALID_SIGNATURE' };
    }
    try {
      const { message } = this.decrypt(encrypt);
      return { ok: true, plainXml: message, encrypt };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : 'DECRYPT_FAILED' };
    }
  }

  encryptXmlReply(plainXml: string, timestamp: string, nonce: string): string {
    const encrypted = this.encrypt(plainXml);
    const sig = this.computeSignature(timestamp, nonce, encrypted);
    return [
      '<xml>',
      `<Encrypt><![CDATA[${encrypted}]]></Encrypt>`,
      `<MsgSignature><![CDATA[${sig}]]></MsgSignature>`,
      `<TimeStamp>${timestamp}</TimeStamp>`,
      `<Nonce><![CDATA[${nonce}]]></Nonce>`,
      '</xml>'
    ].join('');
  }
}

/**
 * Extracts a single flat XML tag value (supporting both CDATA and plain text) without external XML dependencies.
 */
export function extractXmlTag(xml: string, tagName: string): string | undefined {
  const re = new RegExp(
    `<${tagName}>\\s*(?:<!\\[CDATA\\[([\\s\\S]*?)\\]\\]>|([\\s\\S]*?))\\s*</${tagName}>`,
    'i'
  );
  const m = xml.match(re);
  if (!m) return undefined;
  return (m[1] ?? m[2] ?? '').trim();
}

/**
 * Parses top-level flat tags of a decrypted WeCom callback XML payload into a key-value map.
 */
export function parseWeComXml(xml: string): Record<string, string> {
  const result: Record<string, string> = {};
  const inner = xml.replace(/^[\s\S]*?<xml>/i, '').replace(/<\/xml>[\s\S]*$/i, '');
  const tagRegex = /<([A-Za-z0-9_]+)>\s*(?:<!\[CDATA\[([\s\S]*?)\]\]>|([^<]*?))\s*<\/\1>/g;
  let match: RegExpExecArray | null;
  while ((match = tagRegex.exec(inner)) !== null) {
    const key = match[1]!;
    const val = (match[2] ?? match[3] ?? '').trim();
    result[key] = val;
  }
  return result;
}
