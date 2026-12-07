// Hassan's decision loop: one inbound WhatsApp message in, at most one reply out.
const { parseProfile, detectIntent, cleanFirstName, humanize, splitMessages, BARE_NO, checkReply, checkMedicalReply, checkFixedPriceReply, serviceWindowOpen, adWindowOpen, HOUR } = require('./rules');
const { slotsToOffer, freeSlots, parseSlotId, label, pkt, fromPkt } = require('./slots');
const { pkr } = require('./playbook');

const MIN = 60 * 1000;
const monthKey = (d) => d.toISOString().slice(0, 7);
const firstName = (lead) => cleanFirstName(lead.name || lead.fullName || lead.profileName);
// Same person always gets the same wording; different people get different wording.
const pick = (lead, options) => options[[...String(lead.phone || '')].reduce((a, c) => a + c.charCodeAt(0), 0) % options.length];

const HOLDING = {
  faraz: 'Of course. Let me get Faraz to message you personally on this.',
  error: 'Thanks for your message! Someone from the team will reply to you shortly.'
};
const BOT_REPLY = "Yes, I'm Hassan, Peak Performance's AI assistant. Happy to help you, or Faraz can message you himself. Which would you prefer?";
// Said they're not interested: thank them, give the free guide, no pitch.
const NOT_INTERESTED_REPLY = (name) => `No problem at all${name ? `, ${name}` : ''}, thanks for letting me know. Here's a free 10-minute mobility routine our physios put together. You can do it at home, no equipment needed.`;
const NOT_INTERESTED_AGAIN = 'No problem at all. Take care!';
// "Next week", "I'll let you know", "will think about it", "baad mein"...: they've told us when, so don't nudge.
const DEFERRAL = /\b(next week|next month|after (eid|the weekend|this week)|let (u|you) know|will (think|confirm|decide|check|get back|inform)|i'?ll (think|confirm|decide|check|get back|inform)|think about it|get back to (u|you)|later|not this week|busy this week|baad mein|bad mein|baad me|soch( ke| kar)?|sochta|sochti|batata|batati|bata dunga|bata dungi)\b/i;

// Profile details we collect after booking, so the client's profile is ready when they arrive.
const PROFILE_ASK = 'To set up your profile before you arrive, could you send your height, weight and email address?';
const profileMissing = (p = {}) => [!p.heightCm && 'height', !p.weightKg && 'weight', !p.email && 'email address'].filter(Boolean);
const joinList = (xs) => xs.length <= 1 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`;
const NON_TEXT_REPLY = "Sorry, I couldn't open that here. Could you type it out for me?";

// Used when the lead pushes back on price and the AI can't produce a safe reply.
const fixedPriceReply = (service, price, slots) =>
  `I understand. Our prices are fixed and the same for everyone: the ${service} is ${price}. ` +
  (slots.length >= 2 ? `I have ${slots[0].label} or ${slots[1].label}. Which suits you?` : 'Shall I find you a time this week?');

// Used when the lead mentions pain or injury and the AI can't produce a safe reply.
const physioReferral = (price, slots) =>
  `Thanks for telling me, I've noted this. The right next step is a visit to our physiotherapist so they can assess it properly. ` +
  `A physio session is ${price}. ` +
  (slots.length >= 2 ? `I have ${slots[0].label} or ${slots[1].label}. Which suits you?` : 'Shall I find you a time this week?');

const { scoreLead, GRADE_NOTE } = require('./score');

const createAgent = (deps) => {
  const { cfg, store, brain, wa } = deps;
  const now = deps.now || (() => new Date());
  const alert = deps.alert || (async () => {});
  const log = deps.log || console;
  const sleep = deps.sleep || ((ms) => new Promise(r => setTimeout(r, ms)));
  const random = deps.random || Math.random;
  const pace = cfg.pace && cfg.pace.enabled && cfg.replyDelayMs !== 0 ? cfg.pace : null;
  // Roughly how long a person takes to type this (WhatsApp shows "typing…" for up to 25s).
  const typingMs = (text) => Math.min(18000, Math.max(3000, String(text).length * 55));

  // Messages from the same person are handled one at a time; bookings globally.
  const queues = new Map();
  const serial = (key, fn) => {
    const prev = queues.get(key) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    const tail = next.catch(() => {});
    queues.set(key, tail);
    tail.then(() => { if (queues.get(key) === tail) queues.delete(key); });
    return next;
  };

  // ── sending (with the free-mode budget) ──────────────────────────────────
  const record = (lead, by, text, extra = {}) => {
    lead.messages = lead.messages || [];
    lead.messages.push({ by, text, at: now(), ...extra });
  };

  // A booked client stays booked: a chat reply can't move them back to "slot offered".
  const setStage = (lead, stage) => {
    if (lead.stage === 'booked' && ['new', 'qualified', 'slot_offered'].includes(stage)) return;
    lead.stage = stage;
  };

  // Returns true if sent. Free-form text only works inside the 24h window.
  const sendText = async (lead, text, by = 'hassan') => {
    const t = now();
    if (!serviceWindowOpen(lead, t.getTime())) {
      record(lead, 'system', `Not sent (24-hour window closed): ${text}`, { kind: 'note', failed: true });
      return false;
    }
    const freeByAd = adWindowOpen(lead, t.getTime(), cfg);
    if (!freeByAd) {
      const stat = await store.getStat(monthKey(t));
      if (cfg.freeMode && stat.serviceSent >= cfg.freeServiceMessagesPerMonth) {
        record(lead, 'system', `Not sent (free monthly limit reached): ${text}`, { kind: 'note', failed: true });
        if (!stat.limitAlerted) {
          await store.setStat(monthKey(t), { limitAlerted: true });
          await alert('Hassan hit the free message limit', `Hassan has used this month's ${cfg.freeServiceMessagesPerMonth} free replies to non-ad leads, so he has stopped replying to them until next month. Reply from the Inbox, or turn off free mode (HASSAN_FREE_MODE=false).`);
        }
        return false;
      }
    }
    try {
      const waId = await wa.sendText(cfg, lead.phone, text);
      log.log?.(`[hassan] replied to ...${String(lead.phone).slice(-4)}`);
      record(lead, by, text, { waId });
      lead.lastOutboundAt = now();
      if (!freeByAd) {
        const s = await store.bumpStat(monthKey(t), 'serviceSent');
        if (s.serviceSent >= cfg.serviceWarnAt && !s.warned) {
          await store.setStat(monthKey(t), { warned: true });
          await alert('Hassan is near the free message limit', `${s.serviceSent} of ${cfg.freeServiceMessagesPerMonth} free replies used this month (ad leads don't count).`);
        }
      }
      return true;
    } catch (e) {
      log.error('[hassan] send failed:', e.response?.data?.error?.message || e.message);
      record(lead, 'system', `Send failed: ${text}`, { kind: 'note', failed: true });
      return false;
    }
  };

  const sendTemplate = async (lead, name, params, note) => {
    const t = now().getTime();
    if (!name) return false;
    if (cfg.freeMode && !adWindowOpen(lead, t, cfg)) return false; // would cost money
    try {
      const waId = await wa.sendTemplate(cfg, lead.phone, name, params);
      record(lead, 'hassan', note, { waId, kind: 'template' });
      lead.lastOutboundAt = now();
      await store.bumpStat(monthKey(now()), 'templatesSent');
      return true;
    } catch (e) {
      log.error('[hassan] template failed:', e.response?.data?.error?.message || e.message);
      record(lead, 'system', `Template failed: ${note}`, { kind: 'note', failed: true });
      return false;
    }
  };

  const handOff = async (lead, to, reason, holding) => {
    lead.paused = true;
    lead.stage = 'handoff';
    lead.handoffTo = to;
    lead.handoffReason = reason;
    await sendText(lead, holding || HOLDING[to] || HOLDING.faraz);
    lead.lastAlertAt = now();
    const who = 'Faraz';
    const last = [...lead.messages].reverse().find(m => m.by === 'lead');
    await alert(`Hassan handed a chat to ${who}: ${lead.name || lead.profileName || lead.phone}`,
      `${reason}\n\nLead: ${lead.fullName || lead.name || lead.profileName || ''} (+${lead.phone})\nLast message: "${last ? last.text : ''}"\n\nHassan is paused on this chat. Reply from the Inbox in the PP dashboard.`);
  };

  // ── booking ──────────────────────────────────────────────────────────────
  const bookingLock = { key: '__bookings__' };
  const calendar = deps.calendar || null;

  // Times blocked in Google Calendar. If the calendar can't be reached, carry on
  // without it rather than stop booking.
  const calendarBusy = async (from, to) => {
    if (!calendar) return [];
    try { return await calendar.busyBetween(from, to); }
    catch (e) { log.error('[hassan] calendar read failed:', e.response?.data?.error?.message || e.message); return []; }
  };

  const tryBook = (lead, decision) => serial(bookingLock.key, async () => {
    const t = now();
    const serviceKey = decision.service || lead.service || 'assessment';
    const service = cfg.services[serviceKey];
    if (!service || !service.bookable) return { ok: false, reason: 'not_bookable', serviceKey };

    const parsed = parseSlotId(decision.book.slotId);
    const horizon = new Date(t.getTime() + (cfg.bookingDaysAhead + 1) * 24 * HOUR);
    const bookings = await store.bookingsBetween(t, horizon);
    const free = freeSlots(cfg, t, bookings, await calendarBusy(t, horizon));
    const slot = parsed && free.find(s => s.id === decision.book.slotId);
    if (!slot) return { ok: false, reason: 'slot_gone', free };

    let booking = await store.createBooking({
      lead: lead._id, phone: lead.phone, fullName: decision.book.fullName,
      service: serviceKey, price: service.price, slotId: slot.id,
      locationId: slot.locationId, location: slot.location, start: slot.start, status: 'booked'
    });
    if (calendar) {
      try {
        const calendarEventId = await calendar.createEvent({ ...booking, serviceLabel: service.label }, cfg.slotMinutes);
        booking = await store.saveBooking({ ...booking, calendarEventId });
      } catch (e) {
        const why = e.response?.data?.error?.message || e.message;
        log.error('[hassan] calendar event failed:', why);
        await alert(`Add to calendar by hand: ${booking.fullName}, ${slot.label}`, `Hassan booked this slot but couldn't add it to Google Calendar (${why}).`);
      }
    }
    return { ok: true, booking, slot, service, serviceKey };
  });

  const confirmation = (name, slot, service) =>
    `You're booked, ${name}! ${service.label} on ${slot.label} at ${slot.location}. ` +
    `${pkr(service.price)}. ${cfg.paymentNote} Please wear sportswear and trainers. ` +
    `Reply here if anything changes. See you then!`;

  // ── inbound ──────────────────────────────────────────────────────────────
  // 1) Save every incoming message straight away.
  const storeInbound = (msg) => serial(msg.from, async () => {
    let lead = await store.getLead(msg.from);
    if (!lead) lead = { phone: msg.from, stage: 'new', messages: [], followUpsSent: [], paused: false };
    if (lead.messages.some(m => m.waId && m.waId === msg.id)) return { skipped: 'duplicate' };

    const at = msg.at || now();
    if (msg.profileName) lead.profileName = msg.profileName;
    if (!lead.firstInboundAt) lead.firstInboundAt = at;
    lead.lastInboundAt = at;
    lead.followUpsSent = [];
    if (msg.fromAd && !lead.fromAd) {
      lead.fromAd = true;
      lead.adEntryAt = at;
      lead.adHeadline = msg.adHeadline;
    }
    let text = msg.text, kind = msg.type || 'text';
    // Voice notes: listen (transcribe) and treat it like a typed message.
    if (msg.type === 'audio' && msg.mediaId && wa.downloadMedia && brain.transcribe) {
      try {
        const file = await wa.downloadMedia(cfg, msg.mediaId);
        text = `🎤 ${await brain.transcribe(cfg, file.data, file.mime || msg.mime || 'audio/ogg')}`;
        kind = 'voice';
      } catch (e) {
        log.warn?.(`[hassan] couldn't transcribe a voice note: ${e.message}`);
      }
    }
    record(lead, 'lead', text ?? `[${msg.type} message]`, { waId: msg.id, kind });
    // With human pace, the blue ticks come when Hassan "picks up the phone", not instantly.
    if (wa.markRead && !pace) Promise.resolve().then(() => wa.markRead(cfg, msg.id)).catch(() => {});
    return { lead: await store.saveLead(lead), stored: true };
  });

  // 2) Wait before answering: a random 1.5-4 minutes (human pace), or a few seconds.
  //    Back-to-back messages get one reply.
  const timers = new Map(); // phone -> { timer, due }
  const schedule = (phone, due) => {
    const old = timers.get(phone);
    if (old) clearTimeout(old.timer);
    const timer = setTimeout(() => {
      timers.delete(phone);
      respond(phone).catch(e => log.error('[hassan] reply failed:', e.message));
    }, Math.max(0, due - Date.now()));
    timer.unref?.();
    timers.set(phone, { timer, due });
  };
  const handleInbound = async (msg) => {
    const s = await storeInbound(msg);
    if (s.skipped) return s;
    if (!pace) {
      if (!cfg.replyDelayMs) return respond(msg.from);
      schedule(msg.from, Date.now() + cfg.replyDelayMs);
      return { action: 'queued' };
    }
    const waiting = timers.get(msg.from);
    const batch = Date.now() + pace.batchS * 1000;
    const fresh = Date.now() + (pace.minDelayS + random() * (pace.maxDelayS - pace.minDelayS)) * 1000;
    schedule(msg.from, waiting ? Math.max(waiting.due, batch) : fresh);
    return { action: 'queued' };
  };

  // "Picks up the phone": blue ticks + typing…, on their latest message.
  const typing = (lead) => {
    const last = [...(lead.messages || [])].reverse().find(m => m.by === 'lead' && m.waId);
    if (pace && wa.markRead && last) return Promise.resolve(wa.markRead(cfg, last.waId, true)).catch(() => {});
    return Promise.resolve();
  };

  // Send a reply the way a person would: 1-3 short messages, a typing pause before each.
  const sendHuman = async (lead, text, startedAt = Date.now()) => {
    const parts = splitMessages(humanize(text));
    let ok = false;
    for (let i = 0; i < parts.length; i++) {
      if (pace) {
        if (i > 0) await typing(lead);
        const spent = i === 0 ? Date.now() - startedAt : 0;
        await sleep(Math.max(0, typingMs(parts[i]) - spent));
      }
      ok = await sendText(lead, parts[i]);
      if (!ok) break;
    }
    return ok;
  };

  const TEXT_KINDS = new Set(['text', 'button', 'interactive', 'voice']);

  // 3) Answer everything the lead said since our last message.
  const respondNow = async (phone) => {
    const lead = await store.getLead(phone);
    if (!lead) return { skipped: 'no_lead' };
    const pending = [];
    for (let i = lead.messages.length - 1; i >= 0; i--) {
      const m = lead.messages[i];
      if (m.by === 'lead') pending.unshift(m);
      else if (m.by === 'system') continue;
      else break;
    }
    if (!pending.length) return { skipped: 'already_answered' };
    // A 👍 or other emoji reaction needs no reply.
    const needsReply = pending.filter(m => (m.kind || 'text') !== 'reaction');
    if (!needsReply.length) return { skipped: 'reaction_only' };
    const texts = needsReply.filter(m => TEXT_KINDS.has(m.kind || 'text')).map(m => String(m.text).replace(/^🎤 /, '(voice note) '));
    const text = texts.length ? texts.join('\n') : null;

    // A person is handling this chat: stay quiet, nudge them.
    if (lead.paused) {
      log.log?.(`[hassan] paused on ...${String(lead.phone).slice(-4)}, not replying (turn him back on from the inbox)`);
      if (!lead.lastAlertAt || now() - new Date(lead.lastAlertAt) > 30 * MIN) {
        lead.lastAlertAt = now();
        await alert(`New message from ${lead.name || lead.profileName || lead.phone} (Hassan paused)`, `"${pending.map(m => m.text).join(' / ')}"\n\nReply from the Inbox in the PP dashboard.`);
      }
      return { lead: await store.saveLead(lead), action: 'paused' };
    }

    lead.replyAttemptFor = needsReply[needsReply.length - 1].waId || null;
    const startedAt = Date.now();
    await typing(lead);

    if (text === null) {
      if (needsReply.some(m => m.kind === 'audio')) {
        await alert(`Voice note from ${lead.name || lead.profileName || lead.phone}: Hassan couldn't listen to it`,
          `Hassan asked them to type it. If they don't, call them on +${lead.phone} today: the WhatsApp reply window closes 24 hours after their message.`);
      }
      await sendText(lead, NON_TEXT_REPLY);
      return { lead: await store.saveLead(lead), action: 'non_text' };
    }

    const intent = detectIntent(text);
    if (intent.handoff) {
      await handOff(lead, intent.handoff, intent.reason);
      return { lead: await store.saveLead(lead), action: 'handoff' };
    }
    if (intent.botCheck) {
      await sendText(lead, BOT_REPLY);
      return { lead: await store.saveLead(lead), action: 'bot_check' };
    }

    // Booked and we asked for profile details: save whatever they sent, ask only for what's missing.
    if (lead.stage === 'booked' && lead.profile?.askedAt && !lead.profile?.completedAt) {
      const got = parseProfile(text);
      if (got.heightCm || got.weightKg || got.email) {
        lead.profile = { ...lead.profile, ...got };
        const missing = profileMissing(lead.profile);
        if (missing.length) {
          await sendText(lead, `Thanks! Could you also send your ${joinList(missing)}?`);
        } else {
          lead.profile.completedAt = now();
          await sendText(lead, `Perfect, thanks${firstName(lead) ? ` ${firstName(lead)}` : ''}! Your profile is ready for your assessment. See you then!`);
          const p = lead.profile;
          await alert(`Profile details: ${lead.fullName || lead.name || lead.phone}`,
            `Full name: ${lead.fullName || lead.name || '-'}\nHeight: ${p.heightCm} cm\nWeight: ${p.weightKg} kg\nEmail: ${p.email}\nPhone: +${lead.phone}\n\nSet up their profile before they arrive.`);
        }
        return { lead: await store.saveLead(lead), action: 'profile' };
      }
    }

    // Not interested: a short, kind reply plus the free mobility guide. No pitch, no more follow-ups.
    if (intent.notInterested && lead.stage === 'booked') {
      await handOff(lead, 'faraz', 'Booked client said they are not interested: may want to cancel', 'No problem. Faraz will message you shortly about your booking.');
      return { lead: await store.saveLead(lead), action: 'handoff' };
    }
    if (intent.notInterested) {
      lead.stage = 'lost';
      const g = cfg.freeGuide || {};
      const guideReady = g.enabled && g.url && (process.env.HASSAN_FREE_GUIDE_URL || !g.file || require('fs').existsSync(g.file));
      if (lead.guideSentAt || !guideReady) {
        if (!guideReady && !lead.guideSentAt) log.error('[hassan] free guide not set up, so it was not sent');
        await sendText(lead, NOT_INTERESTED_AGAIN);
        return { lead: await store.saveLead(lead), action: 'not_interested' };
      }
      const ok = await sendText(lead, NOT_INTERESTED_REPLY(firstName(lead)));
      if (ok) {
        try {
          const waId = await wa.sendDocument(cfg, lead.phone, g.url, g.filename, g.caption);
          record(lead, 'hassan', `[Free guide] ${g.filename}`, { waId, kind: 'document' });
          lead.guideSentAt = now();
          lead.lastOutboundAt = now();
        } catch (e) {
          const why = e.response?.data?.error?.message || e.message;
          log.error('[hassan] free guide failed:', why);
          record(lead, 'system', `Free guide not sent: ${why}`, { kind: 'note', failed: true });
        }
      }
      return { lead: await store.saveLead(lead), action: 'not_interested' };
    }

    // Lab photos / sample report: send them if we have them, otherwise Faraz sends them.
    // (Never "I'll ask the team" and then nothing.)
    if (intent.media && !intent.medical && !intent.pricePushback) {
      const kind = intent.media;
      const links = (cfg.media && (kind === 'sample' ? cfg.media.sample : cfg.media.labPhotos)) || [];
      if (!links.length || !wa.sendImage) {
        await handOff(lead, 'faraz', kind === 'sample' ? 'Asked for a sample report: please send one' : 'Asked for photos of the lab: please send some',
          kind === 'sample' ? 'Sure, Faraz from our team will send you a sample report shortly.' : 'Sure, Faraz from our team will send you some photos of the lab shortly.');
        return { lead: await store.saveLead(lead), action: 'handoff' };
      }
      if (!(lead.mediaSent || []).includes(kind)) {
        const intro = kind === 'sample'
          ? "Sure, here's what a client gets after the assessment (sample, name hidden)."
          : "Sure, here's our lab.";
        if (await sendHuman(lead, intro, startedAt)) {
          for (const link of links) {
            try {
              const isPdf = /\.pdf($|\?)/i.test(link);
              const waId = isPdf
                ? await wa.sendDocument(cfg, lead.phone, link, 'Peak Performance sample report.pdf', '')
                : await wa.sendImage(cfg, lead.phone, link, '');
              record(lead, 'hassan', `[${kind === 'sample' ? 'Sample' : 'Lab photo'}] ${decodeURIComponent(link.split('/').pop())}`, { waId, kind: isPdf ? 'document' : 'image' });
              lead.lastOutboundAt = now();
            } catch (e) {
              record(lead, 'system', `Not sent: ${link} (${e.response?.data?.error?.message || e.message})`, { kind: 'note', failed: true });
            }
          }
          lead.mediaSent = [...(lead.mediaSent || []), kind];
        }
        // If they asked anything else in the same message, let the AI answer that too.
        if (text.replace(/[^\p{L}]+/gu, ' ').trim().split(/\s+/).length <= 4) {
          await sendHuman(lead, lead.stage === 'slot_offered' ? 'Did either of those times work for you?' : 'Anything else you want to know before you come in?');
          return { lead: await store.saveLead(lead), action: 'media' };
        }
      }
    }

    // Pain or injury: noted, and we steer them to a physio assessment (no handoff).
    const medical = !!intent.medical;
    const priceFixed = !!intent.pricePushback;
    if (priceFixed) record(lead, 'system', 'Pushed back on price: Hassan told them prices are fixed', { kind: 'note' });
    if (medical) {
      lead.mentionedPain = true;
      lead.service = 'physio';
      record(lead, 'system', 'Mentioned pain or injury: Hassan is steering them to a physio assessment', { kind: 'note' });
    }

    // Ask the AI, then check its answer against the hard rules.
    const t = now();
    const horizon = new Date(t.getTime() + (cfg.bookingDaysAhead + 1) * 24 * HOUR);
    const slots = slotsToOffer(cfg, t, await store.bookingsBetween(t, horizon), await calendarBusy(t, horizon));
    const problemsWith = (d) => {
      if (d.book || d.handoff) return [];
      return [...checkReply(d.reply, cfg), ...(medical ? checkMedicalReply(d.reply) : []), ...(priceFixed ? checkFixedPriceReply(d.reply) : [])];
    };
    const fallback = (why) => (medical ? physioFallback(why) : priceFixed ? priceFallback(why) : null);
    const priceFallback = async (why) => {
      const key = cfg.services[lead.service] ? lead.service : 'assessment';
      const svc = cfg.services[key];
      setStage(lead, 'slot_offered');
      await sendText(lead, fixedPriceReply(svc.label, pkr(svc.price), slots));
      log.error(`[hassan] used the standard fixed-price reply (${why})`);
      return { lead: await store.saveLead(lead), action: 'fixed_price' };
    };
    const physioFallback = async (why) => {
      setStage(lead, 'slot_offered');
      await sendText(lead, physioReferral(pkr(cfg.services.physio.price), slots));
      log.error(`[hassan] used the standard physio reply (${why})`);
      return { lead: await store.saveLead(lead), action: 'physio_referral' };
    };
    let decision;
    try {
      decision = await brain.think(cfg, { lead, messages: lead.messages, slots, now: t, medical, priceFixed });
      let problems = problemsWith(decision);
      if (problems.length) {
        decision = await brain.think(cfg, { lead, messages: lead.messages, slots, now: t, medical, priceFixed, feedback: problems.join('; ') });
        problems = problemsWith(decision);
        if (problems.length) {
          if (medical || priceFixed) return fallback(problems.join('; '));
          await handOff(lead, 'faraz', `Hassan's reply failed the safety check (${problems.join('; ')})`, HOLDING.error);
          return { lead: await store.saveLead(lead), action: 'unsafe_reply' };
        }
      }
    } catch (e) {
      log.error('[hassan] AI failed:', e.message);
      if (medical || priceFixed) return fallback(`AI error: ${e.message}`);
      await handOff(lead, 'faraz', `Hassan couldn't think of a reply (AI error: ${e.message})`, HOLDING.error);
      return { lead: await store.saveLead(lead), action: 'ai_error' };
    }
    if (medical && !decision.book && !decision.handoff) decision.service = 'physio';

    if (decision.leadName && !lead.name) lead.name = decision.leadName;
    if (decision.service && cfg.services[decision.service]) lead.service = decision.service;

    if (decision.handoff) {
      const holding = decision.reply && !checkReply(decision.reply, cfg).length ? decision.reply : undefined;
      await handOff(lead, decision.handoff, decision.handoffReason || 'Hassan asked for help', holding);
      return { lead: await store.saveLead(lead), action: 'handoff' };
    }

    if (decision.book) {
      if (!decision.book.fullName) {
        setStage(lead, 'slot_offered');
        await sendText(lead, 'Great choice! What full name should I put the booking under?');
        return { lead: await store.saveLead(lead), action: 'ask_name' };
      }
      const r = await tryBook(lead, decision);
      if (r.ok) {
        lead.stage = 'booked';
        lead.fullName = decision.book.fullName;
        lead.service = r.serviceKey;
        if (!lead.name) lead.name = decision.book.fullName.split(/\s+/)[0];
        await sendText(lead, confirmation(firstName(lead), r.slot, r.service));
        if (cfg.profileIntake !== false && profileMissing(lead.profile).length) {
          await sendText(lead, PROFILE_ASK);
          lead.profile = { ...(lead.profile || {}), askedAt: now() };
        }
        await alert(`New booking: ${lead.fullName}, ${r.slot.label}`,
          `${r.service.label} (${pkr(r.service.price)})\n${r.slot.label} at ${r.slot.location}\nPhone: +${lead.phone}\nBooked by Hassan.`);
        return { lead: await store.saveLead(lead), action: 'booked', booking: r.booking };
      }
      if (r.reason === 'not_bookable') {
        await handOff(lead, 'faraz', 'Wants a home visit: Faraz to arrange the time', 'Perfect. Faraz will message you personally to arrange the home visit.');
        return { lead: await store.saveLead(lead), action: 'handoff' };
      }
      const two = (r.free || []).slice(0, 2);
      setStage(lead, 'slot_offered');
      await sendText(lead, two.length === 2
        ? `Sorry, that slot just got taken. I can do ${two[0].label} or ${two[1].label}. Which suits you?`
        : 'Sorry, that slot just got taken. Let me get Faraz to find you a time.');
      return { lead: await store.saveLead(lead), action: 'slot_gone' };
    }

    if (decision.stage) setStage(lead, decision.stage);
    await sendHuman(lead, decision.reply, startedAt);
    return { lead: await store.saveLead(lead), action: 'replied' };
  };

  // 4) First time Hassan answers someone new, email the team what was said.
  const NOTIFY_ACTIONS = new Set(['replied', 'booked', 'ask_name', 'physio_referral', 'fixed_price', 'non_text', 'bot_check', 'slot_gone', 'media']);
  const notifyNewLead = async (r) => {
    if (!cfg.notifyNewLeads || !r || !r.lead || !NOTIFY_ACTIONS.has(r.action)) return r;
    const lead = r.lead;
    if (lead.newLeadAlertAt) return r;
    // Chats that started before this feature existed don't count as new.
    if (lead.firstInboundAt && now() - new Date(lead.firstInboundAt) > 48 * HOUR) return r;
    const who = lead.name || lead.profileName || 'New lead';
    const theirs = (lead.messages || []).filter(m => m.by === 'lead').slice(-5).map(m => `${who}: ${m.text}`);
    const ours = [...(lead.messages || [])].reverse().find(m => m.by === 'hassan' && !m.failed);
    const source = lead.fromAd ? `Meta ad${lead.adHeadline ? ` ("${lead.adHeadline}")` : ''}` : lead.fromForm ? 'Meta lead form' : 'WhatsApp (website or direct)';
    lead.newLeadAlertAt = now();
    await alert(`New lead: ${who} (+${lead.phone})`, [
      ...theirs, '',
      ours ? `Hassan: ${ours.text}` : 'Hassan: (no reply sent)', '',
      `Came from: ${source}`,
      `Status: ${r.action === 'booked' ? 'booked' : lead.stage}`, '',
      'Full chat: PP dashboard > Inbox.'
    ].join('\n'));
    return { ...r, lead: await store.saveLead(lead) };
  };
  const respond = (phone) => serial(phone, async () => notifyNewLead(await respondNow(phone)));

  // ── follow-ups and reminders (run every few minutes) ─────────────────────
  const FOLLOW_UPS = [
    // Worded like a person checking in, and different for different people.
    { key: 'same_day', afterHours: 3, from: 'outbound', freeForm: true,
      text: (n, lead) => lead.mentionedPain
        ? pick(lead, [`${n ? `${n}, ` : ''}how is it feeling today? Whenever you'd like it looked at properly, our physio can see you any evening`,
                      `Hey${n ? ` ${n}` : ''}, is it still bothering you? Our physio can take a proper look whenever suits you`])
        : pick(lead, [`Hey${n ? ` ${n}` : ''}, quick question: what's the one thing you'd most like to improve right now? Strength, mobility, or getting rid of a niggle?`,
                      `${n ? `${n}, ` : ''}what are you training for at the moment? Happy to tell you what the assessment would show for that`,
                      `Hi${n ? ` ${n}` : ''}, anything you'd like to know about how it works?`]) },
    { key: 'day1', afterHours: 22, from: 'inbound', freeForm: true,
      text: (n, lead) => lead.mentionedPain
        ? `Hi${n ? ` ${n}` : ''}, how's it feeling today? If it's still bothering you, our physio can take a look any evening`
        : pick(lead, [`Hi${n ? ` ${n}` : ''}, most people who come in are surprised how different their left and right sides are. It's usually the hidden reason progress stalls or niggles keep coming back. Curious what yours looks like?`,
                      `Hey${n ? ` ${n}` : ''}, the whole thing takes 30 mins and you leave knowing exactly what's holding you back and how to fix it`,
                      `Hi${n ? ` ${n}` : ''}, still thinking about it? Happy to answer anything`]) },
    { key: 'day3', afterHours: 72, from: 'inbound', template: 'day3',
      note: 'Day 3 follow-up (template)' },
    { key: 'day7', afterHours: 156, from: 'inbound', template: 'day7',
      note: 'Day 7 follow-up (template)' }
  ];

  // The form follow-up template (optionally with a video header). Marks it sent even if it fails: never retried.
  const sendFormNudge = async (lead) => {
    const tpl = cfg.whatsapp.templates.formNudge;
    const first = firstName(lead) || 'there';
    const vars = cfg.whatsapp.formNudgeVars ?? 1;
    const video = cfg.whatsapp.formNudgeHasVideo !== false ? (cfg.media?.formNudgeVideo || '') : '';
    lead.followUpsSent = [...(lead.followUpsSent || []), 'form_nudge'];
    try {
      const waId = await wa.sendTemplate(cfg, lead.phone, tpl, vars > 0 ? [first] : [], video ? { headerVideo: video } : {});
      const text = String(cfg.whatsapp.formNudgeText || 'Form follow-up (template)').replace('{{1}}', first);
      record(lead, 'hassan', video ? `[video] ${text}` : text, { waId, kind: 'template' });
      lead.lastOutboundAt = now();
      await store.bumpStat(monthKey(now()), 'templatesSent');
      return true;
    } catch (e) {
      log.error('[hassan] form follow-up failed:', e.response?.data?.error?.message || e.message);
      record(lead, 'system', 'Form follow-up not sent', { kind: 'note', failed: true });
      return false;
    }
  };

  // Form leads who got the opener at least a day ago and never replied, and haven't had the follow-up.
  const silentFormLeads = async () => {
    const cutoff = now().getTime() - 24 * HOUR;
    return (await store.leadsAwaitingFollowUp())
      .filter(l => l.fromForm && !l.lastInboundAt && !l.notInterested && l.lastOutboundAt && new Date(l.lastOutboundAt).getTime() < cutoff)
      .filter(l => !(l.followUpsSent || []).includes('form_nudge'))
      .sort((a, b) => new Date(b.formAt || b.lastOutboundAt) - new Date(a.formAt || a.lastOutboundAt));
  };

  // One-off batch: preview by default, send only when asked.
  const formNudgeBatch = async ({ limit = 10, send = false } = {}) => {
    const tpl = cfg.whatsapp.templates.formNudge;
    if (!tpl) return { ok: false, error: 'Set HASSAN_TPL_FORM_NUDGE to the approved template name first.' };
    const all = await silentFormLeads();
    const pick = all.slice(0, limit);
    const people = pick.map(l => ({ name: l.name || l.profileName || '-', phone: `...${String(l.phone).slice(-4)}`, formAt: l.formAt || null }));
    if (!send) return { ok: true, preview: true, template: tpl, video: cfg.media?.formNudgeVideo || null, eligible: all.length, wouldSend: people };
    let sent = 0, failed = 0;
    for (const l of pick) {
      const ok = await serial(l.phone, async () => {
        const lead = await store.getLead(l.phone);
        if (!lead || lead.lastInboundAt || (lead.followUpsSent || []).includes('form_nudge')) return null;
        const r = await sendFormNudge(lead);
        await store.saveLead(lead);
        return r;
      });
      if (ok) sent++; else if (ok === false) failed++;
      await sleep(1500);
    }
    return { ok: true, sent, failed, remaining: Math.max(all.length - pick.length, 0), people };
  };

  const followUpLead = (phone) => serial(phone, async () => {
    const lead = await store.getLead(phone);
    if (!lead || lead.paused || !['new', 'qualified', 'slot_offered'].includes(lead.stage)) return null;
    // Filled the form, got our opener, never replied: one gentle second message after a day.
    const formNudgeTpl = cfg.whatsapp.templates.formNudge;
    if (lead.fromForm && !lead.lastInboundAt && formNudgeTpl && lead.lastOutboundAt && !(lead.followUpsSent || []).includes('form_nudge')) {
      const since = now().getTime() - new Date(lead.lastOutboundAt).getTime();
      if (since < 24 * HOUR || since > 96 * HOUR) return null;
      await sendFormNudge(lead);
      await store.saveLead(lead);
      return 'form_nudge';
    }
    if (!lead.lastOutboundAt || !lead.lastInboundAt) return null;
    if (new Date(lead.lastOutboundAt) < new Date(lead.lastInboundAt)) return null; // we owe them a reply
    const t = now().getTime();
    const sent = new Set(lead.followUpsSent || []);
    // They said "next week" / "I'll let you know": no nudges in the next few days, only the day-7 check-in.
    const lastSaid = [...(lead.messages || [])].reverse().find(m => m.by === 'lead')?.text || '';
    // A plain "no": stop nudging altogether.
    if (BARE_NO.test(lastSaid)) {
      lead.followUpsSent = FOLLOW_UPS.map(f => f.key);
      await store.saveLead(lead);
      return null;
    }
    if (DEFERRAL.test(lastSaid) && ['same_day', 'day1', 'day3'].some(k => !sent.has(k))) {
      ['same_day', 'day1', 'day3'].forEach(k => sent.add(k));
      lead.followUpsSent = [...sent];
      await store.saveLead(lead);
    }

    for (const f of FOLLOW_UPS) {
      if (sent.has(f.key)) continue;
      const base = new Date(f.from === 'outbound' ? lead.lastOutboundAt : lead.lastInboundAt).getTime();
      if (t < base + f.afterHours * HOUR) return null; // not due yet; later ones aren't either
      let ok;
      if (f.freeForm) {
        if (!serviceWindowOpen(lead, t)) { lead.followUpsSent = [...sent, f.key]; continue; } // missed: skip
        ok = await sendText(lead, f.text(firstName(lead), lead));
      } else {
        ok = await sendTemplate(lead, cfg.whatsapp.templates[f.template], [firstName(lead) || 'there'], f.note);
      }
      lead.followUpsSent = [...sent, f.key]; // mark even if skipped, so it never repeats
      await store.saveLead(lead);
      return ok ? f.key : null;
    }
    return null;
  });

  const remindBooking = async (b) => {
    const lead = await store.getLead(b.phone);
    if (!lead) return null;
    const t = now().getTime();
    const start = new Date(b.start).getTime();
    const due = [
      { key: 'day_before', from: start - 26 * HOUR, to: start - 6 * HOUR },
      { key: 'two_hours', from: start - 2.5 * HOUR, to: start - 0.5 * HOUR }
    ].find(r => t >= r.from && t < r.to && !(b.remindersSent || []).includes(r.key));
    if (!due) return null;
    // Booked recently? They've just had the confirmation, so no reminder yet.
    const bookedAgo = b.createdAt ? t - new Date(b.createdAt).getTime() : Infinity;
    if (bookedAgo < (due.key === 'day_before' ? 12 : 3) * HOUR) return null;
    // Booked less than a day ahead: the confirmation was their day-before message, so only the
    // on-the-day reminder goes (it still lands inside WhatsApp's 24h free-reply window).
    const bookedAhead = b.createdAt ? start - new Date(b.createdAt).getTime() : Infinity;
    if (due.key === 'day_before' && bookedAhead < 22 * HOUR) {
      b.remindersSent = [...(b.remindersSent || []), due.key];
      await store.saveBooking(b);
      return null;
    }

    const service = cfg.services[b.service] || { label: 'session' };
    const n = firstName(lead);
    const when = label(new Date(b.start));
    let ok = false;
    if (serviceWindowOpen(lead, t)) {
      const time = new Date(b.start).toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit', timeZone: 'Asia/Karachi' }).replace(':00', '').replace(' ', '').toLowerCase();
      const sameDay = new Date(b.start).toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi' }) === new Date(t).toLocaleDateString('en-GB', { timeZone: 'Asia/Karachi' });
      const text = due.key === 'two_hours'
        ? `Hi ${n || 'there'}, just a reminder that we'll see you today at ${time} at ${b.location}. Wear sportswear and trainers, and reply here if you're running late.`
        : `Hi ${n || 'there'}, a quick reminder about your ${service.label} ${sameDay ? 'today' : 'tomorrow'} at ${time} at ${b.location}. Reply here if you need to change the time.`;
      const ask = lead.profile?.askedAt && !lead.profile?.completedAt && due.key === 'day_before' ? ` And if you haven't yet, please send your ${joinList(profileMissing(lead.profile))} so we can set up your profile.` : '';
      ok = await sendText(lead, text + ask);
    } else {
      ok = await sendTemplate(lead, cfg.whatsapp.templates.reminder, [n || 'there', when], `Reminder for ${when} (template)`);
    }
    b.remindersSent = [...(b.remindersSent || []), due.key]; // never retry
    await store.saveBooking(b);
    await store.saveLead(lead);
    return ok ? due.key : null;
  };

  // ── nightly report email (once a day, after cfg.digestTime Karachi time) ──
  const STAGE_LABEL = { new: 'just started', qualified: 'chatting', slot_offered: 'offered a slot', booked: 'BOOKED', handoff: 'needs you', lost: 'not interested' };
  const dailyDigest = async () => {
    if (!cfg.dailyDigest || !store.listLeads) return false;
    const t = now(); const p = pkt(t);
    const [dh, dm] = String(cfg.digestTime || '22:30').split(':').map(Number);
    if (p.h * 60 + p.min < dh * 60 + (dm || 0)) return false;
    const day = `${p.y}-${String(p.m + 1).padStart(2, '0')}-${String(p.d).padStart(2, '0')}`;
    const stat = await store.getStat(monthKey(t));
    if (stat.lastDigestDay === day) return false;
    await store.setStat(monthKey(t), { lastDigestDay: day }); // mark first so it never sends twice
    const start = fromPkt(p.y, p.m, p.d, 0, 0);
    const today = (await store.listLeads({ limit: 500 })).filter(l => l.lastInboundAt && new Date(l.lastInboundAt) >= start);
    const count = (f) => today.filter(f).length;
    const booked = count(l => l.stage === 'booked');
    const fresh = count(l => l.firstInboundAt && new Date(l.firstInboundAt) >= start);
    const needYou = count(l => l.paused || l.stage === 'handoff');
    const order = { handoff: 0, booked: 1, slot_offered: 2, qualified: 3, new: 4, lost: 5 };
    const lines = today
      .sort((a, b) => (order[a.paused ? 'handoff' : a.stage] ?? 9) - (order[b.paused ? 'handoff' : b.stage] ?? 9))
      .map(l => {
        const last = (l.messages || []).slice(-1)[0];
        const said = last ? ` | last: "${String(last.text || '').slice(0, 80)}"` : '';
        const sc = scoreLead(l, t.getTime());
        return `- [${sc.grade}] ${l.name || l.profileName || 'Unknown'} (+${l.phone}): ${l.paused ? 'needs you' : (STAGE_LABEL[l.stage] || l.stage)}${l.fromAd ? ' [ad]' : ''}${l.fromForm ? ' [form]' : ''}${said}`;
      });
    await alert(`Hassan daily report: ${today.length} chats, ${fresh} new, ${booked} booked`, today.length
      ? [`Today: ${today.length} people messaged (${fresh} new), ${booked} booked, ${needYou} need you.`, '', ...lines, '', 'Full chats: PP dashboard > Inbox.'].join('\n')
      : 'Nobody messaged Hassan today.');
    return true;
  };

  const runScheduled = async () => {
    const results = { followUps: 0, reminders: 0, caughtUp: 0 };
    try { results.digest = await dailyDigest(); } catch (e) { log.error('[hassan] daily report failed:', e.message); }
    // Replies that were waiting when the server restarted: answer them now (once per message).
    if (pace && store.leadsAwaitingReply) {
      const t = now().getTime();
      for (const l of await store.leadsAwaitingReply(new Date(t - 20 * HOUR))) {
        const last = [...(l.messages || [])].reverse().find(m => m.by === 'lead');
        if (timers.has(l.phone) || !last || (last.waId && l.replyAttemptFor === last.waId)) continue;
        if (t - new Date(l.lastInboundAt).getTime() < (pace.maxDelayS + 120) * 1000) continue;
        try { const r = await respond(l.phone); if (r && r.action) results.caughtUp++; } catch (e) { log.error('[hassan] catch-up reply failed:', e.message); }
      }
    }
    for (const lead of await store.leadsAwaitingFollowUp()) {
      try { if (await followUpLead(lead.phone)) results.followUps++; } catch (e) { log.error('[hassan] follow-up failed:', e.message); }
    }
    const t = now();
    const upcoming = await store.bookingsBetween(t, new Date(t.getTime() + 27 * HOUR));
    for (const b of upcoming.filter(x => x.status === 'booked')) {
      try { if (await serial(b.phone, () => remindBooking(b))) results.reminders++; } catch (e) { log.error('[hassan] reminder failed:', e.message); }
    }
    return results;
  };

  // ── team actions from the Inbox ──────────────────────────────────────────
  const staffReply = (phone, text) => serial(phone, async () => {
    const lead = await store.getLead(phone);
    if (!lead) throw Object.assign(new Error('Lead not found'), { statusCode: 404 });
    if (!serviceWindowOpen(lead, now().getTime())) {
      throw Object.assign(new Error('WhatsApp only lets you reply within 24 hours of their last message. Wait for them to message again.'), { statusCode: 409 });
    }
    const ok = await sendText(lead, text, 'staff');
    const saved = await store.saveLead(lead);
    if (!ok) throw Object.assign(new Error('WhatsApp did not accept the message. Check the chat for details.'), { statusCode: 502 });
    return saved;
  });

  // Team starts a new chat: WhatsApp only allows an approved template for this.
  const staffStart = (phoneIn, name) => {
    const phone = normalizePhone(phoneIn);
    if (!phone) return Promise.reject(Object.assign(new Error('Enter a valid number, e.g. 0300 1234567 or +92 300 1234567.'), { statusCode: 400 }));
    return serial(phone, async () => {
      let lead = await store.getLead(phone);
      if (lead && serviceWindowOpen(lead, now().getTime())) {
        throw Object.assign(new Error('This person messaged in the last 24 hours. Open their chat and reply there instead.'), { statusCode: 409 });
      }
      if (!lead) lead = { phone, stage: 'new', messages: [], followUpsSent: [], paused: false };
      const first = String(name || '').trim().split(/\s+/)[0] || 'there';
      if (name && !lead.name) lead.name = String(name).trim();
      const tpl = cfg.whatsapp.templates.open;
      if (!tpl) throw Object.assign(new Error('No opening template is set up yet.'), { statusCode: 400 });
      const text = String(cfg.whatsapp.openText || '').replace('{{1}}', first);
      try {
        const waId = await wa.sendTemplate(cfg, phone, tpl, [first]);
        record(lead, 'staff', text, { waId, kind: 'template' });
        lead.lastOutboundAt = now();
        await store.bumpStat(monthKey(now()), 'templatesSent');
      } catch (e) {
        const why = e.response?.data?.error?.message || e.message;
        log.error('[hassan] opening template failed:', why);
        throw Object.assign(new Error(`WhatsApp did not send it: ${why}`), { statusCode: 502 });
      }
      return store.saveLead(lead);
    });
  };

  // ── Meta lead form: someone filled the form, so Hassan messages them first ──
  // f = { id, createdAt, name, phone, answers: [{question, answer}] }
  const formLead = async (f) => {
    const phone = normalizePhone(f.phone);
    const answersText = (f.answers || []).map(a => `${a.question} ${a.answer}`).join('\n');
    if (!phone) {
      await alert(`Form lead with no usable WhatsApp number: ${f.name || 'unknown'}`,
        `${f.name || 'Someone'} filled the lead form but the number "${f.phone || ''}" isn't a valid WhatsApp number, so Hassan couldn't message them.\n\n${answersText}`);
      return { skipped: 'bad_phone' };
    }
    return serial(phone, async () => {
      let lead = await store.getLead(phone);
      if (lead && (lead.formLeadIds || []).includes(f.id)) return { skipped: 'already_seen' };
      if (!lead) lead = { phone, stage: 'new', messages: [], followUpsSent: [], paused: false };

      lead.fromForm = true;
      lead.formAt = f.createdAt || now();
      lead.formLeadIds = [...(lead.formLeadIds || []), f.id];
      lead.formAnswers = f.answers || [];
      if (f.name && !lead.name) lead.name = f.name.trim();
      if (!lead.service) lead.service = 'assessment';
      if (lead.stage === 'new') lead.stage = 'qualified';
      record(lead, 'system', `Filled the lead form. ${(f.answers || []).map(a => `${a.question} ${a.answer}`).join(' · ')}`, { kind: 'note' });

      const who = `${f.name || 'Someone'} (+${phone})`;
      // Already chatting, booked, with a person, or messaged by us in the last 2 days: no second opener.
      const recentlyMessaged = lead.lastOutboundAt && now() - new Date(lead.lastOutboundAt) < 48 * HOUR;
      if (lead.messages.some(m => m.by === 'lead') || lead.paused || lead.stage === 'booked' || recentlyMessaged) {
        const saved = await store.saveLead(lead);
        await alert(`Form lead already in a chat: ${f.name || phone}`, `${who} filled the lead form. They're already in a WhatsApp chat (or were messaged recently), so Hassan didn't send another opener.\n\n${answersText}`);
        return { lead: saved, action: 'already_in_chat' };
      }

      const first = cleanFirstName(f.name || lead.name || lead.profileName) || 'there';
      const useForm = !!cfg.whatsapp.templates.form;
      const tpl = useForm ? cfg.whatsapp.templates.form : cfg.whatsapp.templates.open;
      const text = String((useForm && cfg.whatsapp.formText) || cfg.whatsapp.openText || '').replace('{{1}}', first);
      let sent = false; let why = '';
      if (!tpl) why = 'no opening template is set up';
      else {
        try {
          const waId = await wa.sendTemplate(cfg, phone, tpl, [first]);
          record(lead, 'hassan', text, { waId, kind: 'template' });
          lead.lastOutboundAt = now();
          await store.bumpStat(monthKey(now()), 'templatesSent');
          sent = true;
        } catch (e) {
          why = e.response?.data?.error?.message || e.message;
          log.error('[hassan] form lead template failed:', why);
          record(lead, 'system', `Opening message not sent: ${why}`, { kind: 'note', failed: true });
        }
      }
      const saved = await store.saveLead(lead);
      const sc = scoreLead(saved || lead, now().getTime());
      const tag = `[${sc.grade}] `;
      const why2 = `\n\nLead score ${sc.grade} (${GRADE_NOTE[sc.grade]}): ${sc.reasons.join(', ') || 'no signals yet'}`;
      if (sent) {
        await alert(`${tag}New form lead: ${f.name || phone}. Hassan messaged them${sc.grade === 'A' ? '. CALL NOW' : ''}`, `${who} filled the lead form and Hassan has sent them a WhatsApp. He'll take over when they reply.${sc.grade === 'A' ? ' Call them within the hour: they want to come in soon.' : ''}\n\n${answersText}${why2}`);
      } else {
        await alert(`${tag}New form lead: ${f.name || phone}. MESSAGE THEM YOURSELF`, `${who} filled the lead form but Hassan couldn't message them (${why}). Please message them on WhatsApp.\n\n${answersText}${why2}`);
      }
      return { lead: saved, action: sent ? 'messaged' : 'not_sent', why };
    });
  };

  const setPaused = (phone, paused) => serial(phone, async () => {
    const lead = await store.getLead(phone);
    if (!lead) throw Object.assign(new Error('Lead not found'), { statusCode: 404 });
    lead.paused = !!paused;
    if (!paused && lead.stage === 'handoff') lead.stage = lead.fullName ? 'booked' : 'qualified';
    record(lead, 'system', paused ? 'Hassan paused by the team' : 'Hassan switched back on', { kind: 'note' });
    return store.saveLead(lead);
  });

  return { handleInbound, respond, runScheduled, dailyDigest, staffReply, staffStart, formLead, setPaused, followUpLead, formNudgeBatch };
};

// 0300 1234567 / +92 300 1234567 / 923001234567 -> 923001234567
const normalizePhone = (raw) => {
  let d = String(raw || '').replace(/\D/g, '');
  if (d.startsWith('00')) d = d.slice(2);
  if (d.startsWith('0')) d = '92' + d.slice(1);
  else if (d.length === 10 && d.startsWith('3')) d = '92' + d;
  return d.length >= 10 && d.length <= 15 ? d : null;
};

module.exports = { createAgent, normalizePhone, HOLDING, BOT_REPLY, NON_TEXT_REPLY, NOT_INTERESTED_REPLY, physioReferral, fixedPriceReply };
