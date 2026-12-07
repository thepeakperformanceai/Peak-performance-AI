// Plugs Hassan into the Express app: Meta's webhook (public), the Inbox API
// (admins only) and the follow-up timer.
const express = require('express');
const axios = require('axios');
const { config } = require('./config');
const { createAgent } = require('./agent');
const { createCalendar, parseServiceAccount } = require('./calendar');
const { mongoStore } = require('./store');
const brain = require('./brain');
const wa = require('./whatsapp');
const leadforms = require('./leadforms');
const { serviceWindowOpen, adWindowOpen } = require('./rules');
const { sendAlertEmail } = require('../services/email.service');
const HassanBooking = require('../models/HassanBooking.model');

let agent = null;
let calendar;
const getCalendar = () => {
  if (calendar !== undefined) return calendar;
  const cfg = config();
  calendar = createCalendar({ calendarId: cfg.calendarId, serviceAccount: parseServiceAccount(cfg.serviceAccountJson) });
  if (cfg.calendarId && !calendar) console.warn('[hassan] GOOGLE_CALENDAR_ID is set but GOOGLE_SERVICE_ACCOUNT_JSON is missing or unreadable: bookings will not reach the calendar');
  return calendar;
};

const getAgent = () => {
  if (agent) return agent;
  const cfg = config();
  agent = createAgent({
    cfg, store: mongoStore, brain, wa, calendar: getCalendar(),
    alert: (subject, text) => sendAlertEmail(cfg.alertEmail, subject, text).catch(e => console.error('[hassan] alert failed:', e.message))
  });
  return agent;
};

// ── Meta lead forms: message everyone who fills one ─────────────────────────
const formsReady = (cfg) => cfg.enabled && cfg.leadForms.enabled && !!cfg.leadForms.token;
const formRun = { lastRunAt: null, lastError: null, formsChecked: 0, submissionsSeen: 0, messaged: 0, runs: 0 };
const badPhoneSeen = new Set(); // don't re-alert the same unusable submission every few minutes
let formBusy = false;

const syncForms = async ({ lookbackHours } = {}) => {
  const cfg = config();
  if (!formsReady(cfg)) return { skipped: !cfg.leadForms.token ? 'META_LEADS_TOKEN is not set' : 'lead forms are switched off' };
  if (formBusy) return { skipped: 'a check is already running' };
  formBusy = true;
  const result = { forms: 0, submissions: 0, messaged: 0, alreadyInChat: 0, notSent: 0, errors: [] };
  try {
    const hours = lookbackHours || cfg.leadForms.lookbackHours;
    const since = Math.floor((Date.now() - hours * 60 * 60 * 1000) / 1000);
    const ids = await leadforms.formIds(cfg);
    result.forms = ids.length;
    for (const formId of ids) {
      let raws = [];
      try { raws = await leadforms.leadsSince(cfg, formId, since); }
      catch (e) { result.errors.push(`form ${formId}: ${e.response?.data?.error?.message || e.message}`); continue; }
      for (const raw of raws) {
        result.submissions++;
        if (badPhoneSeen.has(String(raw.id))) continue;
        const f = leadforms.parseLead(raw);
        try {
          const r = await getAgent().formLead(f);
          if (r.skipped === 'bad_phone') badPhoneSeen.add(f.id);
          if (r.action === 'messaged') result.messaged++;
          if (r.action === 'already_in_chat') result.alreadyInChat++;
          if (r.action === 'not_sent') result.notSent++;
        } catch (e) { result.errors.push(`lead ${f.id}: ${e.message}`); }
      }
    }
    formRun.lastError = result.errors[0] || null;
  } catch (e) {
    const why = e.response?.data?.error?.message || e.message;
    result.errors.push(why); formRun.lastError = why;
    console.error('[hassan] lead form check failed:', why);
  } finally {
    formBusy = false;
    formRun.runs++; formRun.lastRunAt = new Date().toISOString();
    formRun.formsChecked = result.forms; formRun.submissionsSeen = result.submissions; formRun.messaged += result.messaged;
  }
  if (result.messaged) console.log(`[hassan] lead forms: messaged ${result.messaged} new lead(s)`);
  return result;
};

// ── Public webhook: Meta calls this ──────────────────────────────────────────
const webhookRouter = express.Router();

// What the webhook last saw (no secrets), for /status.
const recent = { lastPostAt: null, lastResult: null, lastMessages: 0, posts: 0 };
const keyOk = (req) => { const t = config().whatsapp.verifyToken; return !!t && req.query.key === t; };

// Diagnostics, protected by the verify token: /status?key=… and /connect?key=…&waba=…
webhookRouter.get('/status', (req, res) => {
  if (!keyOk(req)) return res.sendStatus(403);
  const cfg = config();
  res.json({
    hassanEnabled: cfg.enabled,
    hasToken: !!cfg.whatsapp.token, hasPhoneNumberId: !!cfg.whatsapp.phoneNumberId,
    hasAppSecret: !!cfg.whatsapp.appSecret, hasGeminiKey: !!cfg.gemini.key,
    calendarConnected: !!getCalendar(), hasMapsLink: !!cfg.mapsLink,
    webhookPostsSinceRestart: recent.posts, lastPostAt: recent.lastPostAt,
    lastResult: recent.lastResult, lastMessages: recent.lastMessages,
    leadForms: { on: formsReady(cfg), hasToken: !!cfg.leadForms.token, hasPageId: !!cfg.leadForms.pageId,
      template: cfg.whatsapp.templates.form || cfg.whatsapp.templates.open, ...formRun }
  });
});

// The free guide PDF Hassan sends to people who aren't interested (Meta downloads it from here).
webhookRouter.get('/free-guide.pdf', (req, res) => {
  const g = config().freeGuide || {};
  if (!g.file || !require('fs').existsSync(g.file)) return res.sendStatus(404);
  res.type('application/pdf');
  res.setHeader('Content-Disposition', `inline; filename="${g.filename}"`);
  res.sendFile(require('path').resolve(g.file));
});

// Lab photos and sample report/card Hassan sends (Meta downloads them from here).
webhookRouter.get('/media/:file', (req, res) => {
  const name = String(req.params.file || '');
  if (!/^((lab|sample)[\w .()-]*\.(jpe?g|png|pdf)|video[\w .()-]*\.mp4)$/i.test(name)) return res.sendStatus(404);
  const file = require('path').join(config().media.dir, name);
  if (!require('fs').existsSync(file)) return res.sendStatus(404);
  res.sendFile(file);
});

// Send the form follow-up (e.g. the plateau video) to form leads who never replied.
// Preview: /form-nudge?key=…&limit=10   Send for real: add &send=1
webhookRouter.get('/form-nudge', async (req, res) => {
  if (!keyOk(req)) return res.sendStatus(403);
  const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 200);
  res.json(await getAgent().formNudgeBatch({ limit, send: req.query.send === '1' }));
});

// Check lead forms right now: /form-sync?key=…  (optional &hours=48 to look further back)
webhookRouter.get('/form-sync', async (req, res) => {
  if (!keyOk(req)) return res.sendStatus(403);
  const hours = Math.min(Math.max(Number(req.query.hours) || 0, 0), 24 * 90) || undefined;
  res.json(await syncForms({ lookbackHours: hours }));
});

// Turn Hassan back on for one chat: /resume?key=…&phone=923001234567
webhookRouter.get('/resume', async (req, res) => {
  if (!keyOk(req)) return res.sendStatus(403);
  const phone = String(req.query.phone || '').replace(/\D/g, '');
  if (!phone) return res.status(400).json({ error: 'Add &phone=<number with country code, digits only>' });
  try {
    const lead = await getAgent().setPaused(phone, false);
    res.json({ phone: lead.phone, hassanOn: !lead.paused, stage: lead.stage });
  } catch (e) {
    res.status(e.statusCode || 500).json({ error: e.message });
  }
});

webhookRouter.get('/connect', async (req, res) => {
  if (!keyOk(req)) return res.sendStatus(403);
  const cfg = config();
  const waba = String(req.query.waba || '').replace(/\D/g, '');
  if (!waba) return res.status(400).json({ error: 'Add &waba=<WhatsApp account ID>' });
  try {
    const r = await axios.post(`https://graph.facebook.com/${cfg.whatsapp.apiVersion}/${waba}/subscribed_apps`, {}, { headers: { Authorization: `Bearer ${cfg.whatsapp.token}` }, timeout: 20000 });
    const list = await axios.get(`https://graph.facebook.com/${cfg.whatsapp.apiVersion}/${waba}/subscribed_apps`, { headers: { Authorization: `Bearer ${cfg.whatsapp.token}` }, timeout: 20000 });
    res.json({ subscribed: r.data, appsNowConnected: (list.data?.data || []).map(a => a.whatsapp_business_api_data?.name || a.name || a.id) });
  } catch (e) {
    res.status(502).json({ error: e.response?.data?.error?.message || e.message });
  }
});

// Meta's one-time check when you save the webhook URL.
webhookRouter.get('/', (req, res) => {
  const cfg = config();
  if (req.query['hub.mode'] === 'subscribe' && cfg.whatsapp.verifyToken && req.query['hub.verify_token'] === cfg.whatsapp.verifyToken) {
    return res.status(200).send(req.query['hub.challenge']);
  }
  res.sendStatus(403);
});

webhookRouter.post('/', (req, res) => {
  const cfg = config();
  recent.posts++; recent.lastPostAt = new Date().toISOString();
  if (!wa.validSignature(cfg, req.rawBody, req.get('x-hub-signature-256'))) {
    recent.lastResult = cfg.whatsapp.appSecret ? 'rejected: app secret does not match' : 'rejected: WHATSAPP_APP_SECRET not set';
    console.warn(`[hassan] webhook rejected: signature check failed (${cfg.whatsapp.appSecret ? 'WHATSAPP_APP_SECRET does not match the Meta app secret' : 'WHATSAPP_APP_SECRET is not set'})`);
    return res.sendStatus(401);
  }
  res.sendStatus(200); // answer Meta at once; work happens after

  const messages = wa.parseWebhook(req.body);
  console.log(`[hassan] webhook received: ${messages.length} message(s)`);
  recent.lastResult = 'accepted'; recent.lastMessages = messages.length;
  if (!cfg.enabled) return console.warn('[hassan] HASSAN_ENABLED is not true, so not replying');
  for (const m of messages) {
    // The Meta app can hold more than one number (e.g. the old test number).
    // Only answer messages sent to Hassan's own number.
    if (m.to && cfg.whatsapp.phoneNumberId && m.to !== cfg.whatsapp.phoneNumberId) {
      console.log(`[hassan] ignored a message sent to another number in the app (${m.to})`);
      continue;
    }
    console.log(`[hassan] message from ...${String(m.from).slice(-4)} (${m.type})`);
    getAgent().handleInbound(m).catch(e => console.error('[hassan] inbound failed:', e.message));
  }
});

// ── Inbox API: the dashboard (admins only) ───────────────────────────────────
const inboxRouter = express.Router();
const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res)).catch(next);

const { scoreLead } = require('./score');
const summary = (lead, now) => {
  const cfg = config();
  const last = (lead.messages || [])[lead.messages.length - 1];
  return {
    id: lead._id, phone: lead.phone,
    name: lead.fullName || lead.name || lead.profileName || null,
    stage: lead.stage, service: lead.service, paused: lead.paused,
    handoffTo: lead.handoffTo, handoffReason: lead.handoffReason,
    fromAd: lead.fromAd, fromForm: !!lead.fromForm, formAnswers: lead.formAnswers || [], profile: lead.profile || null, mentionedPain: !!lead.mentionedPain,
    canReply: serviceWindowOpen(lead, now),
    adWindowOpen: adWindowOpen(lead, now, cfg),
    score: scoreLead(lead, now),
    lastMessage: last ? { by: last.by, text: last.text, at: last.at } : null,
    updatedAt: lead.updatedAt
  };
};

inboxRouter.get('/status', wrap(async (req, res) => {
  const cfg = config();
  const stat = await mongoStore.getStat(new Date().toISOString().slice(0, 7));
  res.json({
    enabled: cfg.enabled, freeMode: cfg.freeMode,
    whatsappConnected: !!(cfg.whatsapp.token && cfg.whatsapp.phoneNumberId && cfg.whatsapp.appSecret),
    aiConnected: !!cfg.gemini.key,
    freeRepliesUsed: stat.serviceSent || 0, freeRepliesLimit: cfg.freeServiceMessagesPerMonth
  });
}));

inboxRouter.get('/leads', wrap(async (req, res) => {
  const now = Date.now();
  const leads = await mongoStore.listLeads();
  res.json(leads.map(l => summary(l, now)));
}));

inboxRouter.get('/leads/:phone', wrap(async (req, res) => {
  const lead = await mongoStore.getLead(req.params.phone);
  if (!lead) return res.status(404).json({ error: 'Lead not found' });
  res.json({ ...summary(lead, Date.now()), messages: lead.messages });
}));

inboxRouter.post('/leads/:phone/reply', wrap(async (req, res) => {
  const text = String(req.body?.text || '').trim();
  if (!text) return res.status(400).json({ error: 'Type a message first.' });
  if (text.length > 4000) return res.status(400).json({ error: 'Message is too long.' });
  const lead = await getAgent().staffReply(req.params.phone, text);
  res.json({ ...summary(lead, Date.now()), messages: lead.messages });
}));

inboxRouter.post('/start', wrap(async (req, res) => {
  const lead = await getAgent().staffStart(req.body?.phone, req.body?.name);
  res.json({ ...summary(lead, Date.now()), messages: lead.messages });
}));

inboxRouter.post('/leads/:phone/pause', wrap(async (req, res) => {
  const lead = await getAgent().setPaused(req.params.phone, !!req.body?.paused);
  res.json({ ...summary(lead, Date.now()), messages: lead.messages });
}));

inboxRouter.post('/form-sync', wrap(async (req, res) => {
  res.json(await syncForms({ lookbackHours: Number(req.body?.hours) || undefined }));
}));

inboxRouter.get('/bookings', wrap(async (req, res) => {
  const from = new Date(Date.now() - 24 * 60 * 60 * 1000);
  const bookings = await HassanBooking.find({ start: { $gte: from } }).sort({ start: 1 }).limit(200).lean();
  res.json(bookings);
}));

inboxRouter.post('/bookings/:id/status', wrap(async (req, res) => {
  const status = req.body?.status;
  if (!['booked', 'cancelled', 'done', 'no_show'].includes(status)) return res.status(400).json({ error: 'Unknown status' });
  const b = await HassanBooking.findByIdAndUpdate(req.params.id, { $set: { status } }, { new: true }).lean();
  if (!b) return res.status(404).json({ error: 'Booking not found' });
  if (status === 'cancelled' && b.calendarEventId && getCalendar()) {
    try { await getCalendar().deleteEvent(b.calendarEventId); }
    catch (e) { console.error('[hassan] calendar delete failed:', e.response?.data?.error?.message || e.message); }
  }
  res.json(b);
}));

// ── Timer: follow-ups and reminders every 5 minutes ─────────────────────────
let timer = null;
const startScheduler = (everyMs = 5 * 60 * 1000) => {
  if (timer || !config().enabled) return;
  timer = setInterval(() => {
    getAgent().runScheduled().catch(e => console.error('[hassan] scheduled run failed:', e.message));
  }, everyMs);
  timer.unref?.();
  console.log('[hassan] on: replying to WhatsApp and running follow-ups');

  const cfg = config();
  if (formsReady(cfg)) {
    const formTimer = setInterval(() => { syncForms().catch(e => console.error('[hassan] lead form check failed:', e.message)); }, cfg.leadForms.pollMinutes * 60 * 1000);
    formTimer.unref?.();
    setTimeout(() => syncForms().catch(() => {}), 15000).unref?.(); // first check shortly after start
    console.log(`[hassan] lead forms: checking every ${cfg.leadForms.pollMinutes} min`);
  } else if (cfg.leadForms.enabled) {
    console.warn('[hassan] lead forms: META_LEADS_TOKEN is not set, so Hassan is not messaging form leads');
  }
};

module.exports = { webhookRouter, inboxRouter, startScheduler, syncForms };
