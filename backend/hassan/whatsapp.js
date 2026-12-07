// WhatsApp Cloud API (direct to Meta, no provider): send messages, read webhooks.
const axios = require('axios');
const crypto = require('crypto');

const api = (cfg) => axios.create({
  baseURL: `https://graph.facebook.com/${cfg.whatsapp.apiVersion}/${cfg.whatsapp.phoneNumberId}`,
  headers: { Authorization: `Bearer ${cfg.whatsapp.token}`, 'Content-Type': 'application/json' },
  timeout: 20000
});

const sendText = async (cfg, to, body) => {
  const res = await api(cfg).post('/messages', {
    messaging_product: 'whatsapp', recipient_type: 'individual', to,
    type: 'text', text: { preview_url: false, body }
  });
  return res.data?.messages?.[0]?.id || null;
};

// params: list of strings for the template body's {{1}}, {{2}} …
// opts.headerVideo: public https link for a template with a video header.
const sendTemplate = async (cfg, to, name, params = [], opts = {}) => {
  const components = [];
  if (opts.headerVideo) components.push({ type: 'header', parameters: [{ type: 'video', video: { link: opts.headerVideo } }] });
  if (params.length) components.push({ type: 'body', parameters: params.map(text => ({ type: 'text', text: String(text) })) });
  const res = await api(cfg).post('/messages', {
    messaging_product: 'whatsapp', to, type: 'template',
    template: { name, language: { code: cfg.whatsapp.templateLanguage }, components }
  });
  return res.data?.messages?.[0]?.id || null;
};

// Send a document (e.g. a PDF) that Meta downloads from a public https link.
const sendDocument = async (cfg, to, link, filename, caption = '') => {
  const res = await api(cfg).post('/messages', {
    messaging_product: 'whatsapp', recipient_type: 'individual', to,
    type: 'document', document: { link, filename, ...(caption ? { caption } : {}) }
  });
  return res.data?.messages?.[0]?.id || null;
};

// Send an image that Meta downloads from a public https link.
const sendImage = async (cfg, to, link, caption = '') => {
  const res = await api(cfg).post('/messages', {
    messaging_product: 'whatsapp', recipient_type: 'individual', to,
    type: 'image', image: { link, ...(caption ? { caption } : {}) }
  });
  return res.data?.messages?.[0]?.id || null;
};

// Blue ticks, and optionally "typing…" (WhatsApp shows it for up to 25s or until we reply).
const markRead = async (cfg, messageId, typing = false) => {
  try {
    await api(cfg).post('/messages', {
      messaging_product: 'whatsapp', status: 'read', message_id: messageId,
      ...(typing ? { typing_indicator: { type: 'text' } } : {})
    });
  } catch (_) { /* not important */ }
};

// Meta signs every webhook with the app secret. Reject anything unsigned.
const validSignature = (cfg, rawBody, header) => {
  if (!cfg.whatsapp.appSecret) return false;
  if (!rawBody || !header || !header.startsWith('sha256=')) return false;
  const expected = 'sha256=' + crypto.createHmac('sha256', cfg.whatsapp.appSecret).update(rawBody).digest('hex');
  const a = Buffer.from(expected);
  const b = Buffer.from(header);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};

// Flattens Meta's webhook payload into simple inbound messages.
const parseWebhook = (body) => {
  const out = [];
  for (const entry of body?.entry || []) {
    for (const change of entry.changes || []) {
      const v = change.value || {};
      const names = new Map((v.contacts || []).map(c => [c.wa_id, c.profile?.name]));
      for (const m of v.messages || []) {
        let text = null;
        if (m.type === 'text') text = m.text?.body || '';
        else if (m.type === 'button') text = m.button?.text || '';
        else if (m.type === 'interactive') text = m.interactive?.button_reply?.title || m.interactive?.list_reply?.title || '';
        else if (m.type === 'reaction') text = m.reaction?.emoji ? `Reacted ${m.reaction.emoji}` : 'Removed a reaction';
        out.push({
          id: m.id,
          mediaId: m.audio?.id || null,
          mime: m.audio?.mime_type || null,
          from: m.from,
          to: v.metadata?.phone_number_id || null, // which of our numbers it was sent to
          profileName: names.get(m.from) || null,
          at: new Date(Number(m.timestamp) * 1000),
          type: m.type,
          text,
          // Present when the chat started from a Click-to-WhatsApp ad.
          fromAd: !!(m.referral && (m.referral.source_type === 'ad' || m.referral.ctwa_clid)),
          adHeadline: m.referral?.headline || null
        });
      }
    }
  }
  return out;
};

// Voice notes: ask Meta for the file's URL, then download it with the same token.
const downloadMedia = async (cfg, mediaId) => {
  const auth = { Authorization: `Bearer ${cfg.whatsapp.token}` };
  const meta = await axios.get(`https://graph.facebook.com/${cfg.whatsapp.apiVersion}/${mediaId}`, { headers: auth, timeout: 15000 });
  const file = await axios.get(meta.data.url, { headers: auth, responseType: 'arraybuffer', timeout: 30000, maxContentLength: 16 * 1024 * 1024 });
  return { data: Buffer.from(file.data), mime: (meta.data.mime_type || 'audio/ogg').split(';')[0] };
};

module.exports = { downloadMedia, sendText, sendTemplate, sendDocument, sendImage, markRead, validSignature, parseWebhook };
