import crypto from 'crypto';
import type { Request } from 'express';
import type { WhatsAppCandidateOption } from '../src/types.ts';

function cleanEnv(val?: string): string {
  return (val || '').trim().replace(/^["']|["']$/g, '').trim();
}

export interface TwilioReadiness {
  twilioConfigured: boolean;
  twilioAuthEnforced: boolean;
}

export function getTwilioReadiness(): TwilioReadiness {
  const sid = cleanEnv(process.env.TWILIO_ACCOUNT_SID);
  const auth = cleanEnv(process.env.TWILIO_AUTH_TOKEN);
  const hasSid = Boolean(sid && sid !== 'MY_TWILIO_ACCOUNT_SID');
  const hasAuth = Boolean(auth && auth !== 'MY_TWILIO_AUTH_TOKEN');

  return {
    twilioConfigured: hasSid || hasAuth,
    twilioAuthEnforced: hasAuth,
  };
}

export function stripWhatsappPrefix(value?: string): string {
  if (!value) return '';
  return value.replace(/^whatsapp:/i, '').trim();
}

export function isTwilioWebhookBody(body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const obj = body as Record<string, unknown>;
  return (
    typeof obj.MessageSid === 'string' ||
    typeof obj.SmsMessageSid === 'string' ||
    (typeof obj.AccountSid === 'string' && typeof obj.From === 'string')
  );
}

function buildPublicRequestUrl(req: Request): string {
  const forwardedProto = req.header('x-forwarded-proto');
  const proto = forwardedProto ? forwardedProto.split(',')[0].trim() : req.protocol || 'https';
  const forwardedHost = req.header('x-forwarded-host');
  const host = forwardedHost ? forwardedHost.split(',')[0].trim() : req.get('host') || '';
  return `${proto}://${host}${req.originalUrl}`;
}

export function verifyTwilioSignature(
  req: Request,
  signatureHeader: string | undefined
): { enforced: boolean; valid: boolean } {
  const authToken = cleanEnv(process.env.TWILIO_AUTH_TOKEN);
  if (!authToken || authToken === 'MY_TWILIO_AUTH_TOKEN') {
    return { enforced: false, valid: true };
  }

  if (!signatureHeader) {
    return { enforced: true, valid: false };
  }

  const body = (req.body && typeof req.body === 'object'
    ? (req.body as Record<string, unknown>)
    : {}) as Record<string, unknown>;

  const sortedKeys = Object.keys(body).sort();
  const baseUrl = buildPublicRequestUrl(req);
  let payloadStr = baseUrl;
  for (const key of sortedKeys) {
    payloadStr += `${key}${String(body[key] ?? '')}`;
  }

  const expected = crypto.createHmac('sha1', authToken).update(payloadStr, 'utf8').digest('base64');
  const provided = signatureHeader.trim();

  if (expected.length !== provided.length) {
    return { enforced: true, valid: false };
  }

  const valid = crypto.timingSafeEqual(
    Buffer.from(expected, 'utf8'),
    Buffer.from(provided, 'utf8')
  );
  return { enforced: true, valid };
}

function isAllowedTwilioMediaUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return host === 'api.twilio.com' || host.endsWith('.twilio.com');
  } catch {
    return false;
  }
}

export async function downloadTwilioMediaAsBase64(
  mediaUrl: string,
  fallbackMimeType?: string
): Promise<{ base64: string; mimeType: string } | null> {
  const sid = cleanEnv(process.env.TWILIO_ACCOUNT_SID);
  const auth = cleanEnv(process.env.TWILIO_AUTH_TOKEN);

  if (
    !sid ||
    !auth ||
    sid === 'MY_TWILIO_ACCOUNT_SID' ||
    auth === 'MY_TWILIO_AUTH_TOKEN' ||
    !isAllowedTwilioMediaUrl(mediaUrl)
  ) {
    return null;
  }

  const basicAuth = Buffer.from(`${sid}:${auth}`, 'utf8').toString('base64');
  let res = await fetch(mediaUrl, {
    headers: {
      Authorization: `Basic ${basicAuth}`,
    },
    redirect: 'manual',
  });

  // Follow Twilio media CDN redirect without leaking Twilio Basic credentials
  if (res.status >= 300 && res.status < 400) {
    const location = res.headers.get('location');
    if (!location) return null;
    const targetUrl = new URL(location, mediaUrl);
    if (targetUrl.protocol !== 'https:') return null;
    res = await fetch(targetUrl.toString());
  }

  if (!res.ok) {
    console.warn(`Twilio media download failed (${res.status})`);
    return null;
  }

  const contentType = res.headers.get('content-type') || fallbackMimeType || 'audio/ogg';
  const arrayBuffer = await res.arrayBuffer();
  return {
    base64: Buffer.from(arrayBuffer).toString('base64'),
    mimeType: contentType,
  };
}

export function formatTwilioReplyText(
  replyText: string,
  options?: WhatsAppCandidateOption[]
): string {
  if (!options || options.length < 2) {
    return replyText;
  }

  const lines = options.map(
    (opt, idx) =>
      `${idx + 1}. ${opt.packSize || opt.label} — ₦${opt.sellingPrice.toLocaleString('en-NG')} (${opt.stockQuantity} ${opt.unit})`
  );

  return `${replyText}\n\nReply with a number (1-${options.length}):\n${lines.join('\n')}`;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function buildTwimlMessageXml(messageText?: string): string {
  if (!messageText || !messageText.trim()) {
    return '<?xml version="1.0" encoding="UTF-8"?>\n<Response></Response>';
  }
  return `<?xml version="1.0" encoding="UTF-8"?>\n<Response>\n  <Message>${escapeXml(messageText.trim())}</Message>\n</Response>`;
}
