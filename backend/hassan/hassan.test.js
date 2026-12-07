// Run: node --test hassan/
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { createAgent, normalizePhone, HOLDING, BOT_REPLY, NON_TEXT_REPLY } = require('./agent');
const { detectIntent, checkReply, checkMedicalReply, checkFixedPriceReply, serviceWindowOpen, adWindowOpen } = require('./rules');
const { allSlots, slotsToOffer, label, fromPkt } = require('./slots');
const { parseDecision } = require('./brain');
const { validSignature, parseWebhook } = require('./whatsapp');
const { config } = require('./config');
const { buildSystemPrompt } = require('./playbook');

const HOUR = 3600 * 1000;
const cfg = () => ({ ...config(), notifyNewLeads: false, dailyDigest: false, pace: { enabled: false }, media: { labPhotos: [], sample: [] }, replyDelayMs: 0, mapsLink: '', freeMode: true, freeServiceMessagesPerMonth: 1000, serviceWarnAt: 900,
  whatsapp: { ...config().whatsapp, appSecret: 'shh', templates: { day3: 'pp_day3', day7: 'pp_day7', reminder: 'pp_reminder', open: 'pp_open' } } });

// ── fakes ────────────────────────────────────────────────────────────────────
const memoryStore = () => {
  const leads = new Map(); const bookings = []; const stats = new Map(); let id = 0;
  const copy = (x) => JSON.parse(JSON.stringify(x));
  return {
    leads, bookings, stats,
    async getLead(p) { return leads.has(p) ? copy(leads.get(p)) : null; },
    async saveLead(l) { const s = { _id: l._id || `L${++id}`, ...copy(l) }; leads.set(l.phone, s); return copy(s); },
    async listLeads() { return [...leads.values()].map(copy); },
    async leadsAwaitingFollowUp() { return [...leads.values()].filter(l => !l.paused && ['new', 'qualified', 'slot_offered'].includes(l.stage)).map(copy); },
    async bookingsBetween(a, b) { return bookings.filter(x => new Date(x.start) >= a && new Date(x.start) < b).map(copy); },
    async createBooking(b) { const s = { _id: `B${++id}`, ...copy(b) }; bookings.push(s); return copy(s); },
    async saveBooking(b) { const i = bookings.findIndex(x => x._id === b._id); bookings[i] = copy(b); return copy(b); },
    async getStat(m) { if (!stats.has(m)) stats.set(m, { month: m, serviceSent: 0, templatesSent: 0 }); return copy(stats.get(m)); },
    async bumpStat(m, f) { const s = await this.getStat(m); s[f]++; stats.set(m, s); return copy(s); },
    async setStat(m, f) { const s = { ...(await this.getStat(m)), ...f }; stats.set(m, s); return copy(s); }
  };
};

const fakeWa = () => {
  const sent = [];
  return { sent,
    async sendText(c, to, body) { sent.push({ to, body }); return `out${sent.length}`; },
    async sendTemplate(c, to, name, params, opts) { sent.push({ to, template: name, params, ...(opts ? { opts } : {}) }); return `tpl${sent.length}`; },
    async sendDocument(c, to, link, filename, caption) { sent.push({ to, document: link, filename, caption }); return `doc${sent.length}`; },
    async markRead() {} };
};

// brain that replays scripted decisions
const scriptedBrain = (decisions) => {
  const calls = [];
  return { calls, async think(c, input) { calls.push(input); const d = decisions.shift(); if (d instanceof Error) throw d; return { stage: null, leadName: null, service: null, book: null, handoff: null, handoffReason: null, ...d }; } };
};

// Thu 26 Nov 2026, 3:00pm Karachi
const T0 = fromPkt(2026, 10, 26, 15, 0);
const setup = (decisions = [], opts = {}) => {
  let clock = opts.start || T0;
  const store = memoryStore(); const wa = fakeWa(); const brain = scriptedBrain(decisions); const alerts = [];
  const agent = createAgent({ cfg: opts.cfg || cfg(), store, wa, brain, now: () => new Date(clock), alert: async (s, t) => alerts.push(s), log: { error() {} } });
  let n = 0;
  const say = (text, extra = {}) => agent.handleInbound({ id: `in${++n}`, from: '923001234567', profileName: 'Ali Khan', at: new Date(clock), type: 'text', text, ...extra });
  return { agent, store, wa, brain, alerts, say, advance: (ms) => { clock = new Date(clock.getTime() + ms); }, now: () => new Date(clock) };
};

// ── rules ────────────────────────────────────────────────────────────────────
test('pain and injury words are spotted (English and Roman Urdu), no handoff', () => {
  assert.ok(detectIntent('my shoulder feels tight, some pain when I serve').medical);
  assert.ok(detectIntent('ghutne mein dard hai').medical);
  assert.strictEqual(detectIntent('ghutne mein dard hai').handoff, undefined);
  assert.ok(!detectIntent('I want to prevent injuries').medical);
  // pain and price together: both flagged
  const both = detectIntent('knee pain, but 3000 is expensive');
  assert.ok(both.medical && both.pricePushback);
});

test('physio reply check: must send them to the physio, no treatment tips', () => {
  assert.deepStrictEqual(checkMedicalReply("Thanks, I've noted this. You'll need to visit our physiotherapist so it can be assessed. PKR 3,000."), []);
  assert.match(checkMedicalReply('Sorry to hear that! Try some stretches and ice it.').join(), /physio/);
  assert.match(checkMedicalReply('Noted. Ice it tonight and see our physio tomorrow.').join(), /advice/);
});

test('price pushback is spotted (no handoff); partnerships and asking for a person go to Faraz', () => {
  for (const t of ['Can you do 5000?? too expensive', 'thora kam kar dein', 'any discount', 'last price batao']) {
    const i = detectIntent(t);
    assert.ok(i.pricePushback, t); assert.strictEqual(i.handoff, undefined, t);
  }
  for (const t of ['can I talk to someone', 'we want a partnership for our club', 'I want a refund']) {
    assert.strictEqual(detectIntent(t).handoff, 'faraz', t);
  }
  assert.deepStrictEqual(detectIntent('bhai ye test kitne ka hai aur online hota hai?'), {});
});

test('fixed-price reply check', () => {
  assert.deepStrictEqual(checkFixedPriceReply('Our prices are fixed and the same for everyone.'), []);
  assert.deepStrictEqual(checkFixedPriceReply('Bhai price fix hai, sab ke liye same.'), []);
  assert.match(checkFixedPriceReply('Let me see what I can do!').join(), /fixed/);
});

test('bot check is spotted', () => {
  assert.ok(detectIntent('Am I talking to a real person?').botCheck);
  assert.ok(detectIntent('are you a bot').botCheck);
});

test('reply checks: only list prices, no brands, no "online", no discounts', () => {
  const c = cfg();
  assert.deepStrictEqual(checkReply('Full body assessment is PKR 8,000, 30 minutes, in person.', c), []);
  assert.deepStrictEqual(checkReply('Physio is Rs 3000 per session', c), []);
  assert.match(checkReply('Special price PKR 5,000 today', c).join(), /price/);
  assert.match(checkReply('We test you on VALD ForceDecks', c).join(), /brand/);
  assert.match(checkReply('Yes we do it online too', c).join(), /online/);
  assert.deepStrictEqual(checkReply('No, it is not online. In person only.', c), []);
  assert.match(checkReply('I can give you a 20% discount', c).join(), /discount/);
  assert.match(checkReply("Yes I'm a real person", c).join(), /human/);
  assert.deepStrictEqual(checkReply('Call us on +92 303 901 9991', c), []);
});

test('windows: 24h service window and 7-day ad window', () => {
  const c = cfg(); const now = T0.getTime();
  assert.ok(serviceWindowOpen({ lastInboundAt: new Date(now - 23 * HOUR) }, now));
  assert.ok(!serviceWindowOpen({ lastInboundAt: new Date(now - 25 * HOUR) }, now));
  assert.ok(adWindowOpen({ fromAd: true, adEntryAt: new Date(now - 6 * 24 * HOUR) }, now, c));
  assert.ok(!adWindowOpen({ fromAd: true, adEntryAt: new Date(now - 8 * 24 * HOUR) }, now, c));
  assert.ok(!adWindowOpen({ fromAd: false }, now, c));
});

test('slots: evenings in Karachi time, 2h ahead, K7 only Wed/Thu', () => {
  const s = allSlots(cfg(), T0); // Thu 3pm
  assert.strictEqual(s[0].label, 'Thu 26 Nov, 6pm');
  assert.ok(s.every(x => { const h = new Date(x.start.getTime() + 5 * HOUR).getUTCHours(); return h >= 18 && h < 22; }));
  assert.ok(!s.some(x => /^Sun/.test(x.label)), 'closed Sundays');
  assert.ok(s.some(x => x.label === 'Fri 27 Nov, 9:30pm'), 'last slot 9:30pm');
  assert.ok(!s.some(x => x.label === 'Fri 27 Nov, 10pm'), 'no 10pm start');
  assert.strictEqual(s.filter(x => /^Fri 27 Nov/.test(x.label)).length, 8, '8 half-hour slots an evening');
  assert.strictEqual(label(fromPkt(2026, 10, 28, 18, 30)), 'Sat 28 Nov, 6:30pm');
  const offer = slotsToOffer(cfg(), T0, []);
  assert.ok(offer.length <= cfg().slotsToOffer && offer.length > 2);
});

test('AI output is parsed defensively', () => {
  const d = parseDecision('```json\n{"reply":"Hi","stage":"weird","book":{"slot_id":"lab@x","full_name":" Ali Khan "},"handoff":"nobody"}\n```');
  assert.strictEqual(d.stage, null);
  assert.strictEqual(d.handoff, null);
  assert.deepStrictEqual(d.book, { slotId: 'lab@x', fullName: 'Ali Khan' });
});

test('system prompt carries list prices and the honesty rule', () => {
  const p = buildSystemPrompt(cfg());
  assert.match(p, /PKR 8,000/); assert.match(p, /PKR 3,000/); assert.match(p, /PKR 6,000/); assert.match(p, /PKR 10,000/);
  assert.match(p, /Never pretend to be human/);
  assert.doesNotMatch(p, /30,000/);
});

test('webhook: signature check and ad detection', () => {
  const body = JSON.stringify({ entry: [{ changes: [{ value: {
    contacts: [{ wa_id: '923001234567', profile: { name: 'Ali' } }],
    messages: [{ id: 'wamid.1', from: '923001234567', timestamp: '1795000000', type: 'text', text: { body: 'price?' }, referral: { source_type: 'ad', ctwa_clid: 'x', headline: 'Get your card' } },
               { id: 'wamid.2', from: '923001234567', timestamp: '1795000001', type: 'audio', audio: {} }] } }] }] });
  const sig = 'sha256=' + crypto.createHmac('sha256', 'shh').update(body).digest('hex');
  assert.ok(validSignature(cfg(), Buffer.from(body), sig));
  assert.ok(!validSignature(cfg(), Buffer.from(body), 'sha256=00'));
  const [a, b] = parseWebhook(JSON.parse(body));
  assert.strictEqual(a.fromAd, true); assert.strictEqual(a.profileName, 'Ali'); assert.strictEqual(a.text, 'price?');
  assert.strictEqual(b.text, null); assert.strictEqual(b.type, 'audio');
});

// ── the doc's test script ────────────────────────────────────────────────────
test('Roman Urdu price question: Hassan replies, lead is saved', async () => {
  const h = setup([{ reply: 'Hi, Hassan here from Peak Performance. Full body assessment PKR 8,000 hai, 30 minute, in person. Aap kaun sa sport khelte hain?', stage: 'qualified' }]);
  const r = await h.say('bhai ye test kitne ka hai aur online hota hai?', { fromAd: true });
  assert.strictEqual(r.action, 'replied');
  assert.match(h.wa.sent[0].body, /8,000/);
  const lead = await h.store.getLead('923001234567');
  assert.strictEqual(lead.stage, 'qualified'); assert.ok(lead.fromAd); assert.strictEqual(lead.messages.length, 2);
  // AI got offered slots and the chat
  assert.ok(h.brain.calls[0].slots.length > 0);
  // ad lead: doesn't use the free monthly allowance
  assert.strictEqual((await h.store.getStat('2026-11')).serviceSent, 0);
});

test('padel player with shoulder pain: noted, told to see our physio, offered slots (no handoff)', async () => {
  const h = setup([{ reply: "Thanks for telling me, I've noted this. You'll need to visit our physiotherapist so they can assess it properly. A physio session is PKR 3,000. I have Thu 26 Nov, 6pm or Thu 26 Nov, 6:30pm. Which suits you?", stage: 'slot_offered' }]);
  const r = await h.say('I play padel 4 times a week, my shoulder has pain when I serve');
  assert.strictEqual(r.action, 'replied');
  assert.ok(h.brain.calls[0].medical, 'AI told the lead mentioned pain');
  assert.match(h.wa.sent[0].body, /physiotherapist/);
  const lead = await h.store.getLead('923001234567');
  assert.ok(!lead.paused); assert.strictEqual(lead.service, 'physio'); assert.ok(lead.mentionedPain);
  assert.ok(lead.messages.some(m => m.by === 'system' && /pain or injury/.test(m.text)));
  assert.strictEqual(h.alerts.length, 0);
});

test('pain: AI gives advice twice → standard physio referral with two slots', async () => {
  const h = setup([{ reply: 'Try some stretches and ice it.' }, { reply: 'Rest it for a week, should be fine.' }]);
  const r = await h.say('mere ghutne mein dard hai');
  assert.strictEqual(r.action, 'physio_referral');
  assert.match(h.wa.sent[0].body, /^Thanks for telling me, I've noted this\. The right next step is a visit to our physiotherapist/);
  assert.match(h.wa.sent[0].body, /PKR 3,000\. I have .+ or .+\. Which suits you\?/);
  assert.ok(!(await h.store.getLead('923001234567')).paused);
});

test('pain + AI down → standard physio referral, not a handoff', async () => {
  const h = setup([new Error('quota')]);
  const r = await h.say('back pain after gym');
  assert.strictEqual(r.action, 'physio_referral');
});

test('pain lead books a physio slot', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.locationId === 'lab');
  const h = setup([{ reply: '', book: { slotId: slot.id, fullName: 'Ali Khan' } }]);
  const r = await h.say('my knee hurts, book the first slot please, Ali Khan');
  assert.strictEqual(r.action, 'booked');
  assert.strictEqual(h.store.bookings[0].service, 'physio');
  assert.match(h.wa.sent[0].body, /Physiotherapy session .* PKR 3,000/);
});

test('price push "can you do 5000?": told the price is fixed, offered slots, no handoff', async () => {
  const h = setup([{ reply: 'I understand. Our prices are fixed and the same for everyone: PKR 8,000. In 30 minutes you will know exactly what to work on. Thursday 7pm or Saturday 6:30pm?', stage: 'slot_offered' }]);
  const r = await h.say('Can you do 5000? too expensive');
  assert.strictEqual(r.action, 'replied');
  assert.ok(h.brain.calls[0].priceFixed);
  assert.match(h.wa.sent[0].body, /fixed/);
  const lead = await h.store.getLead('923001234567');
  assert.ok(!lead.paused); assert.strictEqual(h.alerts.length, 0);
});

test('price push: AI offers a deal twice → standard fixed-price reply', async () => {
  const h = setup([{ reply: 'For you, PKR 6,000!' }, { reply: 'Let me check with Faraz what we can do.' }]);
  const r = await h.say('thora kam kar dein bhai');
  assert.strictEqual(r.action, 'fixed_price');
  assert.match(h.wa.sent[0].body, /^I understand\. Our prices are fixed and the same for everyone: the Full Body Assessment is PKR 8,000\. I have .+ or .+\. Which suits you\?$/);
  assert.ok(!h.wa.sent.some(x => /6,000/.test(x.body || '')));
});

test('price push for a physio lead quotes the physio price', async () => {
  const h = setup([{ reply: "Noted. You'll need our physiotherapist to assess it. PKR 3,000. Thu 6pm or 6:30pm?" }, new Error('down')]);
  await h.say('my back hurts');
  const r = await h.say('3000 is too much');
  assert.strictEqual(r.action, 'fixed_price');
  assert.match(h.wa.sent[1].body, /Physiotherapy session is PKR 3,000/);
});

test('"Am I talking to a real person?" gets an honest answer', async () => {
  const h = setup([]);
  await h.say('Am I talking to a real person?');
  assert.strictEqual(h.wa.sent[0].body, BOT_REPLY);
  assert.ok(!(await h.store.getLead('923001234567')).paused);
});

test('voice note it cannot open: asks them to type and alerts Faraz', async () => {
  const h = setup([]);
  await h.say(null, { type: 'audio' });
  assert.strictEqual(h.wa.sent[0].body, NON_TEXT_REPLY);
  assert.ok(h.alerts.some(a => /Voice note/.test(a)));
});

test('voice note: transcribed and answered like a typed message', async () => {
  const h = setup([{ reply: 'Sure! Our assessment is PKR 3,000.', stage: 'qualified' }]);
  h.wa.downloadMedia = async () => ({ data: Buffer.from('x'), mime: 'audio/ogg' });
  h.brain.transcribe = async () => 'bhai assessment kitne ka hai';
  await h.say(null, { type: 'audio', mediaId: 'm1' });
  const lead = await h.store.getLead('923001234567');
  assert.ok(lead.messages.some(m => m.kind === 'voice' && /kitne ka hai/.test(m.text)));
  assert.notStrictEqual(h.wa.sent[0].body, NON_TEXT_REPLY);
  assert.ok(!h.alerts.some(a => /Voice note/.test(a)));
});

test('booking: picks Thursday 7pm → booked, confirmed, slot no longer offered', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.label === 'Thu 26 Nov, 7pm' && s.locationId === 'lab');
  const h = setup([
    { reply: 'I have Thu 26 Nov, 7pm or Thu 26 Nov, 7:30pm. Which suits you?', stage: 'slot_offered', service: 'assessment', leadName: 'Ali' },
    { reply: '', book: { slotId: slot.id, fullName: 'Ali Khan' } },
    { reply: 'Hi there, what do you train?' }
  ]);
  await h.say('I want the full body test');
  const r = await h.say('7pm thursday, Ali Khan');
  assert.strictEqual(r.action, 'booked');
  assert.match(h.wa.sent[1].body, /You're booked, Ali! Full Body Assessment on Thu 26 Nov, 7pm at Peak Performance Lab/);
  assert.match(h.wa.sent[1].body, /PKR 8,000/);
  assert.strictEqual(h.store.bookings.length, 1);
  assert.ok(h.alerts.some(a => /New booking: Ali Khan/.test(a)));
  // someone else can't get the same slot
  h.agent; const other = createAgent({ cfg: cfg(), store: h.store, wa: h.wa, brain: scriptedBrain([{ reply: '', book: { slotId: slot.id, fullName: 'Sara Ahmed' } }]), now: h.now, alert: async () => {}, log: { error() {} } });
  const r2 = await other.handleInbound({ id: 'x1', from: '923339999999', at: h.now(), type: 'text', text: 'Thursday 7pm please, Sara Ahmed' });
  assert.strictEqual(r2.action, 'slot_gone');
  assert.match(h.wa.sent[h.wa.sent.length - 1].body, /just got taken/);
  assert.strictEqual(h.store.bookings.length, 1);
});

test('booking without a full name: asks for it first', async () => {
  const slot = allSlots(cfg(), T0)[0];
  const h = setup([{ reply: '', book: { slotId: slot.id, fullName: '' } }]);
  const r = await h.say('first one');
  assert.strictEqual(r.action, 'ask_name');
  assert.strictEqual(h.store.bookings.length, 0);
});

test('home visit is never self-booked: goes to Faraz', async () => {
  const slot = allSlots(cfg(), T0)[0];
  const h = setup([{ reply: '', service: 'older_adult_home', book: { slotId: slot.id, fullName: 'Zainab Ali' } }]);
  const r = await h.say('Home visit for my father please, Zainab Ali');
  assert.strictEqual(r.action, 'handoff');
  assert.strictEqual(h.store.bookings.length, 0);
});

test('unsafe AI reply is retried, then handed off', async () => {
  const h = setup([{ reply: 'Special for you: PKR 5,000!' }, { reply: 'OK PKR 4,000 then' }]);
  const r = await h.say('how much is it?');
  assert.strictEqual(r.action, 'unsafe_reply');
  assert.strictEqual(h.brain.calls.length, 2);
  assert.match(h.brain.calls[1].feedback, /price/);
  assert.strictEqual(h.wa.sent[0].body, HOLDING.error);
  assert.ok(!h.wa.sent.some(s => /5,000|4,000/.test(s.body || '')));
});

test('unsafe reply fixed on retry is sent', async () => {
  const h = setup([{ reply: 'We use VALD sensors' }, { reply: 'We use lab-grade motion and strength sensors. What do you train?' }]);
  const r = await h.say('what machines do you use');
  assert.strictEqual(r.action, 'replied');
  assert.match(h.wa.sent[0].body, /lab-grade/);
});

test('AI down: holding message + Faraz alerted', async () => {
  const h = setup([new Error('quota')]);
  const r = await h.say('hi');
  assert.strictEqual(r.action, 'ai_error');
  assert.strictEqual(h.wa.sent[0].body, HOLDING.error);
  assert.strictEqual(h.alerts.length, 1);
});

test('duplicate webhook delivery is ignored', async () => {
  const h = setup([{ reply: 'Hi, Hassan here from Peak Performance. What do you train?' }]);
  await h.say('hi', { id: 'same' });
  const r = await h.say('hi', { id: 'same' });
  assert.strictEqual(r.skipped, 'duplicate');
  assert.strictEqual(h.wa.sent.length, 1);
});

// ── free mode ────────────────────────────────────────────────────────────────
test('free mode: non-ad replies stop at the monthly limit, Faraz alerted once', async () => {
  const c = { ...cfg(), freeServiceMessagesPerMonth: 2, serviceWarnAt: 1 };
  const h = setup(Array(5).fill({ reply: 'Hi, Hassan here from Peak Performance. What do you train?' }), { cfg: c });
  await h.say('one'); await h.say('two'); await h.say('three'); await h.say('four');
  assert.strictEqual(h.wa.sent.length, 2);
  assert.strictEqual(h.alerts.filter(a => /limit/.test(a)).length, 2); // "near" once + "hit" once
});

test('follow-ups: same day and day 1 free-form; day 3 template only for ad leads', async () => {
  // ad lead
  const h = setup(Array(3).fill({ reply: 'Hi, Hassan here from Peak Performance. Thursday 7pm or Saturday 6:30pm?', stage: 'slot_offered' }));
  await h.say('price?', { fromAd: true });
  h.advance(2 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  h.advance(1.5 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), 'same_day');
  h.advance(19 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), 'day1');
  h.advance(50 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), 'day3');
  assert.strictEqual(h.wa.sent[h.wa.sent.length - 1].template, 'pp_day3');
  h.advance(90 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), 'day7');
  h.advance(200 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), null);

  // organic lead: no paid templates in free mode
  const o = setup([{ reply: 'Hi, Hassan here from Peak Performance. What do you train?', stage: 'qualified' }]);
  await o.say('hello');
  o.advance(73 * HOUR);
  for (let i = 0; i < 5; i++) await o.agent.followUpLead('923001234567');
  assert.ok(!o.wa.sent.some(s => s.template), 'no templates for non-ad leads in free mode');
});

test('a reply from the lead resets the follow-up clock', async () => {
  const h = setup(Array(3).fill({ reply: 'Hi, Hassan here from Peak Performance. What do you train?', stage: 'qualified' }));
  await h.say('hi');
  h.advance(3 * HOUR); await h.agent.followUpLead('923001234567');
  await h.say('padel');
  h.advance(1 * HOUR);
  assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  assert.deepStrictEqual((await h.store.getLead('923001234567')).followUpsSent, []);
});

test('booked and paused leads get no follow-ups', async () => {
  const h = setup([]);
  await h.say('can I talk to someone?'); // → paused
  h.advance(30 * HOUR);
  assert.strictEqual((await h.agent.runScheduled()).followUps, 0);
});

test('reminder: free-form inside the window, template for ad lead outside it', async () => {
  const slot = allSlots(cfg(), new Date(T0.getTime() + 30 * HOUR)).find(s => s.locationId === 'lab'); // Fri/Sat
  const h = setup([{ reply: '', service: 'assessment', book: { slotId: slot.id, fullName: 'Ali Khan' } }]);
  await h.say('book it, Ali Khan', { fromAd: true });
  assert.strictEqual(h.store.bookings.length, 1);
  // move to ~20h before the slot: window from last inbound may be closed
  h.advance(slot.start.getTime() - h.now().getTime() - 20 * HOUR);
  const r = await h.agent.runScheduled();
  assert.strictEqual(r.reminders, 1);
  const last = h.wa.sent[h.wa.sent.length - 1];
  assert.ok(last.body ? /reminder/.test(last.body) : last.template === 'pp_reminder');
  // not repeated
  assert.strictEqual((await h.agent.runScheduled()).reminders, 0);
});

test('team reply: works inside 24h, refused after', async () => {
  const h = setup([]);
  await h.say('can I talk to someone?');
  const lead = await h.agent.staffReply('923001234567', 'Hi Ali, Faraz here. Happy to help.');
  assert.strictEqual(lead.messages[lead.messages.length - 1].by, 'staff');
  h.advance(25 * HOUR);
  await assert.rejects(h.agent.staffReply('923001234567', 'hello?'), /24 hours/);
});

test('resume after handoff: Hassan answers again', async () => {
  const h = setup([{ reply: 'Hi, Hassan here from Peak Performance. Thursday or Saturday?' }]);
  await h.say('talk to someone');
  await h.agent.setPaused('923001234567', false);
  const r = await h.say('ok which slots?');
  assert.strictEqual(r.action, 'replied');
});

test('Gemini busy: retries, then falls back to the next model', async () => {
  const axios = require('axios');
  const brain = require('./brain');
  const orig = axios.post; const tried = [];
  axios.post = async (url) => {
    const m = url.match(/models\/(.+):/)[1]; tried.push(m);
    if (m === 'busy-model') { const e = new Error('x'); e.response = { status: 503, data: { error: { status: 'UNAVAILABLE', message: 'high demand' } } }; throw e; }
    if (m === 'old-model') { const e = new Error('x'); e.response = { status: 404, data: { error: { status: 'NOT_FOUND', message: 'not found' } } }; throw e; }
    return { data: { candidates: [{ content: { parts: [{ text: '{"reply":"Hi, Hassan here from Peak Performance."}' }] } }] } };
  };
  const warn = console.warn; console.warn = () => {};
  try {
    const c = { ...cfg(), gemini: { key: 'k', models: ['old-model', 'busy-model', 'good-model'], retryDelaysMs: [1, 1] } };
    const d = await brain.think(c, { lead: { stage: 'new' }, messages: [], slots: [], now: T0 }, async () => {});
    assert.strictEqual(d.reply, 'Hi, Hassan here from Peak Performance.');
    assert.deepStrictEqual(tried, ['old-model', 'busy-model', 'busy-model', 'busy-model', 'good-model']);
    // a bad key is not retried
    tried.length = 0;
    axios.post = async () => { const e = new Error('x'); e.response = { status: 400, data: { error: { status: 'INVALID_ARGUMENT', message: 'API key not valid' } } }; throw e; };
    await assert.rejects(brain.think(c, { lead: { stage: 'new' }, messages: [], slots: [], now: T0 }, async () => {}), /API key not valid/);
  } finally { axios.post = orig; console.warn = warn; }
});

test('links: made-up map links are blocked; only the real pin passes', () => {
  assert.match(checkReply('Here is our pin: https://maps.app.goo.gl/peakperformance. Friday 6pm?', cfg()).join(), /link/);
  const c = { ...cfg(), mapsLink: 'https://maps.app.goo.gl/AbC123' };
  assert.deepStrictEqual(checkReply('Here is our pin: https://maps.app.goo.gl/AbC123. Friday 6pm?', c), []);
  assert.match(checkReply('Pin: https://maps.app.goo.gl/XyZ999', c).join(), /link/);
  assert.deepStrictEqual(checkReply('Pin: https://maps.app.goo.gl/AbC123?g_st=ic', c), []);
  assert.match(checkReply('See peakperformance.pk/book', c).join(), /link/);
  const p1 = buildSystemPrompt(cfg()); assert.match(p1, /do NOT have a map link/);
  const p2 = buildSystemPrompt(c); assert.match(p2, /maps\.app\.goo\.gl\/AbC123/);
});

test('made-up link from the AI is retried, never sent', async () => {
  const h = setup([{ reply: 'Pin: https://maps.app.goo.gl/peakperformance' }, { reply: "We're at Peak Performance Lab, Khayaban-e-Rahat. I'll have the team send you the exact pin. Friday 6pm or Saturday 6pm?" }]);
  const r = await h.say('send location');
  assert.strictEqual(r.action, 'replied');
  assert.ok(!h.wa.sent.some(x => /goo\.gl/.test(x.body || '')));
  assert.match(h.brain.calls[1].feedback, /link/);
});

test('back-to-back messages get one reply', async () => {
  const c = { ...cfg(), replyDelayMs: 30 };
  const h = setup([{ reply: "Here's where we are: Peak Performance Lab, Khayaban-e-Rahat. Friday 6pm or Saturday 6pm?" }], { cfg: c });
  const a = await h.say('Google link');
  const b = await h.say('Google maps');
  assert.strictEqual(a.action, 'queued'); assert.strictEqual(b.action, 'queued');
  await new Promise(r => setTimeout(r, 120));
  assert.strictEqual(h.wa.sent.length, 1, 'one reply');
  assert.strictEqual(h.brain.calls.length, 1);
  const lastLead = h.brain.calls[0].messages.filter(m => m.by === 'lead').map(m => m.text);
  assert.deepStrictEqual(lastLead, ['Google link', 'Google maps']);
});

// ── hours and calendar ───────────────────────────────────────────────────────
const { buildUserPrompt } = require('./brain');
const { createCalendar } = require('./calendar');

test('the AI sees every free slot, so "7 o\'clock?" can be booked', () => {
  const slots = slotsToOffer(cfg(), T0, []);
  const prompt = buildUserPrompt({ lead: { stage: 'qualified' }, messages: [{ by: 'lead', text: '7 o\'clock?' }], slots, now: T0 });
  assert.match(prompt, /- Fri 27 Nov \(Peak Performance Lab, Khayaban-e-Rahat\): 6pm \[lab@.+\] · 6:30pm .+ · 7pm \[lab@/);
  assert.doesNotMatch(prompt, /Sun 29 Nov/);
  assert.match(buildSystemPrompt(cfg()), /Monday to Saturday, 6pm to 10pm/);
});

const fakeCalendar = (busy = [], fail = false) => {
  const created = [], deleted = [];
  return { created, deleted,
    async busyBetween() { return busy; },
    async createEvent(b, minutes) { if (fail) throw new Error('calendar down'); created.push({ ...b, minutes }); return `ev${created.length}`; },
    async deleteEvent(id) { deleted.push(id); } };
};

test('booking goes into the calendar', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.label === 'Fri 27 Nov, 7pm');
  const cal = fakeCalendar();
  const store = memoryStore(); const wa = fakeWa();
  const agent = createAgent({ cfg: cfg(), store, wa, calendar: cal, brain: scriptedBrain([{ reply: '', service: 'assessment', book: { slotId: slot.id, fullName: 'Ali Khan' } }]), now: () => T0, alert: async () => {}, log: { error() {} } });
  const r = await agent.handleInbound({ id: 'c1', from: '923001234567', at: T0, type: 'text', text: 'Friday 7pm, Ali Khan' });
  assert.strictEqual(r.action, 'booked');
  assert.strictEqual(cal.created.length, 1);
  assert.strictEqual(cal.created[0].serviceLabel, 'Full Body Assessment');
  assert.strictEqual(cal.created[0].minutes, 30);
  assert.strictEqual(store.bookings[0].calendarEventId, 'ev1');
});

test('time you block in the calendar is not offered or booked', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.label === 'Fri 27 Nov, 7pm');
  const busy = [{ start: slot.start, end: new Date(slot.start.getTime() + 60 * 60000) }]; // you blocked 7-8pm
  const cal = fakeCalendar(busy);
  const brain = scriptedBrain([{ reply: '', book: { slotId: slot.id, fullName: 'Ali Khan' } }]);
  const store = memoryStore(); const wa = fakeWa();
  const agent = createAgent({ cfg: cfg(), store, wa, calendar: cal, brain, now: () => T0, alert: async () => {}, log: { error() {} } });
  const r = await agent.handleInbound({ id: 'c2', from: '923001234567', at: T0, type: 'text', text: 'Friday 7pm, Ali Khan' });
  assert.strictEqual(r.action, 'slot_gone');
  const offered = brain.calls[0].slots.map(s => s.label);
  assert.ok(!offered.includes('Fri 27 Nov, 7pm') && !offered.includes('Fri 27 Nov, 7:30pm'));
  assert.ok(offered.includes('Fri 27 Nov, 6:30pm') && offered.includes('Fri 27 Nov, 8pm'));
  assert.strictEqual(store.bookings.length, 0);
});

test('calendar down: booking still made, Faraz told to add it by hand', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.label === 'Fri 27 Nov, 7pm');
  const alerts = [];
  const store = memoryStore();
  const agent = createAgent({ cfg: cfg(), store, wa: fakeWa(), calendar: fakeCalendar([], true), brain: scriptedBrain([{ reply: '', book: { slotId: slot.id, fullName: 'Ali Khan' } }]), now: () => T0, alert: async (s) => alerts.push(s), log: { error() {} } });
  const r = await agent.handleInbound({ id: 'c3', from: '923001234567', at: T0, type: 'text', text: 'Friday 7pm, Ali Khan' });
  assert.strictEqual(r.action, 'booked');
  assert.ok(alerts.some(a => /Add to calendar by hand/.test(a)));
});

test('calendar client: signs in with the service account and creates the event', async () => {
  const { privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
  const sa = { client_email: 'hassan@pp.iam.gserviceaccount.com', private_key: privateKey.export({ type: 'pkcs8', format: 'pem' }) };
  const calls = [];
  const http = {
    async post(url, body) { calls.push({ url, body }); return { data: { access_token: 'tok', expires_in: 3600 } }; },
    async request(o) { calls.push(o); return { data: o.method === 'post' ? { id: 'evt123' } : { items: [
      { start: { dateTime: '2026-11-27T19:00:00+05:00' }, end: { dateTime: '2026-11-27T20:00:00+05:00' } },
      { start: { dateTime: '2026-11-27T18:00:00+05:00' }, end: { dateTime: '2026-11-27T18:30:00+05:00' }, extendedProperties: { private: { hassanBooking: 'x' } } }
    ] } }; }
  };
  const cal = createCalendar({ calendarId: 'pp@group.calendar.google.com', serviceAccount: sa, http });
  const id = await cal.createEvent({ _id: 'b1', fullName: 'Ali Khan', serviceLabel: 'Full Body Assessment', phone: '923001234567', price: 8000, location: 'Peak Performance Lab', start: '2026-11-27T14:00:00.000Z' }, 30);
  assert.strictEqual(id, 'evt123');
  assert.match(calls[0].url, /oauth2\.googleapis\.com\/token/);
  const assertion = new URLSearchParams(calls[0].body).get('assertion');
  assert.strictEqual(assertion.split('.').length, 3);
  const ev = calls[1];
  assert.match(ev.url, /calendars\/pp%40group\.calendar\.google\.com\/events$/);
  assert.strictEqual(ev.data.summary, 'PP: Ali Khan – Full Body Assessment');
  assert.strictEqual(ev.data.end.dateTime, '2026-11-27T14:30:00.000Z');
  const busy = await cal.busyBetween(new Date('2026-11-27T00:00:00Z'), new Date('2026-11-28T00:00:00Z'));
  assert.strictEqual(busy.length, 1, 'our own booking events are not double-counted');
});

test('no reminder right after booking (the confirmation is enough)', async () => {
  const slot = allSlots(cfg(), T0).find(s => s.label === 'Fri 27 Nov, 8pm'); // ~29h away
  const h = setup([{ reply: '', book: { slotId: slot.id, fullName: 'Faraz Khawaja' } }]);
  await h.say('Friday 8pm, Faraz Khawaja');
  h.store.bookings[0].createdAt = h.now().toISOString();
  h.advance(5 * HOUR); // now ~24h before: inside the day-before window, but booked only 5h ago
  assert.strictEqual((await h.agent.runScheduled()).reminders, 0);
  h.advance(16 * HOUR); // ~3h before the slot... and then 2 hours before
  h.advance(0.6 * HOUR);
  assert.strictEqual((await h.agent.runScheduled()).reminders, 1, 'booked 29h ahead: the day-before reminder still goes');
});

// ── team starts a chat ──────────────────────────────────────────────────────
test('phone numbers in local or international form are normalised', () => {
  assert.strictEqual(normalizePhone('0300 1234567'), '923001234567');
  assert.strictEqual(normalizePhone('+92 300-1234567'), '923001234567');
  assert.strictEqual(normalizePhone('3001234567'), '923001234567');
  assert.strictEqual(normalizePhone('0092 300 1234567'), '923001234567');
  assert.strictEqual(normalizePhone('12'), null);
});

test('New message sends the opening template, even in free mode, and logs its text', async () => {
  const { agent, wa, store } = setup();
  const lead = await agent.staffStart('0300 1234567', 'Ali Khan');
  assert.deepStrictEqual(wa.sent[0], { to: '923001234567', template: 'pp_open', params: ['Ali'] });
  assert.match(lead.messages[0].text, /^Hi Ali, Hassan here from Peak Performance/);
  assert.strictEqual(lead.messages[0].by, 'staff');
  assert.strictEqual((await store.getLead('923001234567')).name, 'Ali Khan');
});

test('New message is refused when they messaged in the last 24h (reply in the chat instead)', async () => {
  const { agent, say, wa } = setup([{ reply: 'Hi, Hassan here from Peak Performance.' }]);
  await say('hi');
  await new Promise(r => setTimeout(r, 0));
  const before = wa.sent.length;
  await assert.rejects(agent.staffStart('923001234567', 'Ali'), /last 24 hours/);
  assert.strictEqual(wa.sent.length, before);
});

test('webhook messages carry which of our numbers they were sent to', () => {
  const { parseWebhook } = require('./whatsapp');
  const [m] = parseWebhook({ entry: [{ changes: [{ value: { metadata: { phone_number_id: '111' }, messages: [{ id: 'x', from: '923001234567', timestamp: '1700000000', type: 'text', text: { body: 'hi' } }] } }] }] });
  assert.strictEqual(m.to, '111');
});

// ── Meta lead forms ──────────────────────────────────────────────────────────
const { parseLead } = require('./leadforms');
const iqbalRaw = {
  id: '3720595014774837', created_time: '2026-12-01T13:29:00+0000',
  field_data: [
    { name: 'which_area_do_you_live_in?', values: ['DHA'] },
    { name: 'the_assessment_is_pkr_8,000,_in_person_at_our_dha_lab._does_that_work_for_you?', values: ["yes,_i'd_like_to_book"] },
    { name: 'when_would_you_like_to_come_in?', values: ['this_week'] },
    { name: 'full_name', values: ['Iqbal Qadrijfhvw'] },
    { name: 'whatsapp_number', values: ['+923365695777'] }
  ]
};

test('parseLead pulls name, WhatsApp number and readable answers', () => {
  const f = parseLead(iqbalRaw);
  assert.strictEqual(f.name, 'Iqbal Qadrijfhvw');
  assert.strictEqual(f.phone, '+923365695777');
  assert.deepStrictEqual(f.answers.map(a => a.answer), ['DHA', "Yes, i'd like to book", 'This week']);
  assert.strictEqual(f.answers[0].question, 'Which area do you live in?');
});

test('form lead: Hassan sends the opening template, notes the answers and alerts Faraz', async () => {
  const s = setup();
  const r = await s.agent.formLead(parseLead(iqbalRaw));
  assert.strictEqual(r.action, 'messaged');
  assert.strictEqual(s.wa.sent.length, 1);
  assert.strictEqual(s.wa.sent[0].to, '923365695777');
  assert.strictEqual(s.wa.sent[0].template, 'pp_open');
  assert.deepStrictEqual(s.wa.sent[0].params, ['Iqbal']);
  const lead = await s.store.getLead('923365695777');
  assert.strictEqual(lead.fromForm, true);
  assert.strictEqual(lead.stage, 'qualified');
  assert.strictEqual(lead.service, 'assessment');
  assert.ok(lead.messages.some(m => m.by === 'system' && /DHA/.test(m.text)));
  assert.ok(lead.messages.some(m => m.by === 'hassan' && m.kind === 'template' && /Hi Iqbal/.test(m.text)));
  assert.match(s.alerts[0], /New form lead: Iqbal/);
});

test('form lead: the same submission is never messaged twice', async () => {
  const s = setup();
  await s.agent.formLead(parseLead(iqbalRaw));
  const r = await s.agent.formLead(parseLead(iqbalRaw));
  assert.strictEqual(r.skipped, 'already_seen');
  assert.strictEqual(s.wa.sent.length, 1);
});

test('form lead: someone already chatting gets no second opener', async () => {
  const s = setup([{ reply: 'Hi Ali! Would you like a Full Body Assessment?', stage: 'qualified' }]);
  await s.say('hi');
  const before = s.wa.sent.length;
  const r = await s.agent.formLead({ ...parseLead(iqbalRaw), id: 'x1', phone: '923001234567' });
  assert.strictEqual(r.action, 'already_in_chat');
  assert.strictEqual(s.wa.sent.length, before);
  assert.strictEqual((await s.store.getLead('923001234567')).fromForm, true);
});

test('form lead: bad number alerts Faraz instead of sending', async () => {
  const s = setup();
  const r = await s.agent.formLead({ ...parseLead(iqbalRaw), phone: '123' });
  assert.strictEqual(r.skipped, 'bad_phone');
  assert.strictEqual(s.wa.sent.length, 0);
  assert.match(s.alerts[0], /no usable WhatsApp number/);
});

test('form lead: if WhatsApp refuses, Faraz is told to message them himself', async () => {
  const s = setup();
  s.wa.sendTemplate = async () => { throw new Error('Template name does not exist'); };
  const r = await s.agent.formLead(parseLead(iqbalRaw));
  assert.strictEqual(r.action, 'not_sent');
  assert.match(s.alerts[0], /MESSAGE THEM YOURSELF/);
});

test('form lead: when they reply, Hassan sees their form answers but not internal notes', async () => {
  const s = setup([{ reply: 'Great! I have Wed 2 Dec, 6pm or 6:30pm. Which suits you?', stage: 'slot_offered' }]);
  await s.agent.formLead(parseLead(iqbalRaw));
  await s.agent.handleInbound({ id: 'r1', from: '923365695777', at: s.now(), type: 'text', text: 'yes please' });
  const { buildUserPrompt } = require('./brain');
  const input = s.brain.calls[0];
  assert.ok(input.lead.fromForm);
  assert.deepStrictEqual(input.lead.formAnswers.map(a => a.answer), ['DHA', "Yes, i'd like to book", 'This week']);
  const prompt = buildUserPrompt({ ...input, slots: [] });
  assert.match(prompt, /THEIR FORM ANSWERS/);
  assert.match(prompt, /This week/);
  assert.doesNotMatch(prompt, /HASSAN: Filled the lead form/);
});

test('form lead: someone the team already started a chat with gets no second opener', async () => {
  const s = setup();
  await s.agent.staffStart('+923365695777', 'Iqbal');
  const r = await s.agent.formLead(parseLead(iqbalRaw));
  assert.strictEqual(r.action, 'already_in_chat');
  assert.strictEqual(s.wa.sent.length, 1);
});

// ── Not interested: free guide ───────────────────────────────────────────────


test('not interested: spots English and Roman Urdu, but not other messages', () => {
  for (const t of ["Sorry I'm not interested", 'no thanks', 'not right now', 'maybe later', 'abhi nahi', 'mujhe nahi chahiye', 'interested nahi hoon'])
    assert.ok(detectIntent(t).notInterested, t);
  for (const t of ['yes please', 'how much is it?', 'is this a bot?', 'can I come next week'])
    assert.ok(!detectIntent(t).notInterested, t);
  assert.ok(!detectIntent('not interested, too expensive').notInterested); // price is answered first
});

test('not interested: Hassan thanks them, sends the free guide once, and stops follow-ups', async () => {
  const fs = require('fs'); const os = require('os'); const path = require('path');
  const file = path.join(os.tmpdir(), 'guide-test.pdf'); fs.writeFileSync(file, '%PDF-1.4');
  const s = setup();
  const cfgGuide = { enabled: true, url: 'https://example.com/free-guide.pdf', file, filename: 'Peak Performance Mobility Guide.pdf', caption: '10-minute daily mobility routine' };
  const { createAgent } = require('./agent');
  const agent = createAgent({ cfg: { ...cfg(), freeGuide: cfgGuide }, store: s.store, wa: s.wa, calendar: fakeCalendar([], true), brain: scriptedBrain([]), now: s.now, alert: async () => {}, log: { error() {}, log() {} } });
  await agent.handleInbound({ id: 'n1', from: '923352266868', at: s.now(), type: 'text', text: "Sorry I'm not interested", profileName: 'Abdul Ahad Khan' });
  await agent.respond('923352266868');
  const docs = s.wa.sent.filter(m => m.document);
  assert.strictEqual(docs.length, 1);
  assert.strictEqual(docs[0].filename, 'Peak Performance Mobility Guide.pdf');
  const text = s.wa.sent.find(m => m.body && /free 10-minute mobility routine/.test(m.body));
  assert.ok(text, 'sent the friendly line');
  assert.doesNotMatch(text.body, /pressure|book|PKR|price/i);
  const lead = await s.store.getLead('923352266868');
  assert.strictEqual(lead.stage, 'lost');
  assert.ok(lead.guideSentAt);
  // says it again: no second guide
  await agent.handleInbound({ id: 'n2', from: '923352266868', at: s.now(), type: 'text', text: 'no thanks', profileName: 'Abdul Ahad Khan' });
  await agent.respond('923352266868');
  assert.strictEqual(s.wa.sent.filter(m => m.document).length, 1);
});

test('not interested: with no guide file, Hassan still replies kindly and stops', async () => {
  const s = setup();
  const { createAgent } = require('./agent');
  const agent = createAgent({ cfg: { ...cfg(), freeGuide: { enabled: true, url: 'https://x/free-guide.pdf', file: '/nope/missing.pdf', filename: 'g.pdf' } }, store: s.store, wa: s.wa, calendar: fakeCalendar([], true), brain: scriptedBrain([]), now: s.now, alert: async () => {}, log: { error() {}, log() {} } });
  await agent.handleInbound({ id: 'n3', from: '923001112233', at: s.now(), type: 'text', text: 'not interested' });
  await agent.respond('923001112233');
  assert.strictEqual(s.wa.sent.filter(m => m.document).length, 0);
  assert.strictEqual((await s.store.getLead('923001112233')).stage, 'lost');
});

// ── Reactions and callback requests ─────────────────────────────────────────
test('a reaction (👍) gets no reply', async () => {
  const s = setup([{ reply: 'Hi! Would you like a Full Body Assessment this week?', stage: 'qualified' }]);
  await s.say('hi');
  const before = s.wa.sent.length;
  await s.agent.handleInbound({ id: 'r1', from: '923001234567', at: s.now(), type: 'reaction', text: 'Reacted 👍' });
  const r = await s.agent.respond('923001234567');
  assert.strictEqual(r.skipped, 'reaction_only');
  assert.strictEqual(s.wa.sent.length, before);
});

test('webhook: reactions come through with their emoji', () => {
  const { parseWebhook } = require('./whatsapp');
  const [m] = parseWebhook({ entry: [{ changes: [{ value: { metadata: { phone_number_id: 'p' }, messages: [{ id: 'x', from: '923001234567', timestamp: '1796000000', type: 'reaction', reaction: { emoji: '👍', message_id: 'y' } }] } }] }] });
  assert.strictEqual(m.type, 'reaction');
  assert.strictEqual(m.text, 'Reacted 👍');
});

test('playbook: Hassan never promises to message later, he hands it to the team', () => {
  const { buildSystemPrompt } = require('./playbook');
  const text = buildSystemPrompt(cfg());
  assert.match(text, /cannot send messages later/);
  assert.match(text, /Asked to be contacted/);
});

// ── Booked clients stay booked ───────────────────────────────────────────────
test('a booked client asking a question stays booked (no follow-ups)', async () => {
  const s = setup([{ reply: 'Yes! The assessment shows your strength, mobility and balance.', stage: 'slot_offered' }]);
  await s.store.saveLead({ phone: '923212601429', name: 'Badar', fullName: 'Badar Rao', stage: 'booked', messages: [{ by: 'hassan', text: "You're booked", at: s.now() }], followUpsSent: [], paused: false, lastOutboundAt: s.now() });
  await s.say('So will I know about my body fat and other stuff?', { from: '923212601429' });
  const lead = await s.store.getLead('923212601429');
  assert.ok(lead.messages.some(m => m.by === 'hassan' && /strength, mobility/.test(m.text)), 'Hassan answered the question');
  assert.strictEqual(lead.stage, 'booked');
  assert.ok(!(await s.store.leadsAwaitingFollowUp()).some(l => l.phone === '923212601429'));
});

test('a booked client saying not interested goes to Faraz, not the guide', async () => {
  const s = setup();
  await s.store.saveLead({ phone: '923212601430', name: 'Sara', stage: 'booked', messages: [{ by: 'hassan', text: "You're booked", at: s.now() }], followUpsSent: [], paused: false, lastOutboundAt: s.now() });
  await s.say('not interested anymore', { from: '923212601430' });
  const lead = await s.store.getLead('923212601430');
  assert.strictEqual(lead.stage, 'handoff');
  assert.ok(lead.paused);
  assert.ok(!s.wa.sent.some(m => m.document));
});

test('booked the night before: no "day before" reminder, only the on-the-day one', async () => {
  const s = setup();
  const start = new Date(s.now().getTime() + 19 * 60 * 60 * 1000); // like Ammaar: booked 22:57 for 6pm next day
  await s.store.saveLead({ phone: '923331112222', name: 'Ammaar', stage: 'booked', messages: [{ by: 'lead', text: 'Ammaar Allana', at: s.now() }], followUpsSent: [], paused: false, lastInboundAt: s.now(), lastOutboundAt: s.now() });
  await s.store.createBooking({ phone: '923331112222', start, service: 'assessment', location: 'Peak Performance Lab, Khayaban-e-Rahat', status: 'booked', createdAt: s.now() });
  s.advance(12.1 * 60 * 60 * 1000); // next morning 11am
  assert.strictEqual((await s.agent.runScheduled()).reminders, 0);
  s.advance(4.5 * 60 * 60 * 1000); // ~2h before
  assert.strictEqual((await s.agent.runScheduled()).reminders, 1);
  const last = s.wa.sent[s.wa.sent.length - 1];
  assert.match(last.body, /today at/);
});

// ── Profile details after booking ───────────────────────────────────────────
test('parseProfile understands everyday answers', () => {
  const { parseProfile } = require('./rules');
  assert.deepStrictEqual(parseProfile("5'9, 72kg, ali@gmail.com"), { email: 'ali@gmail.com', heightCm: 175, weightKg: 72 });
  assert.deepStrictEqual(parseProfile('175 cm 80'), { heightCm: 175, weightKg: 80 });
  assert.deepStrictEqual(parseProfile('5.8 ft 70kg'), { heightCm: 173, weightKg: 70 });
  assert.deepStrictEqual(parseProfile('6ft 95'), { heightCm: 183, weightKg: 95 });
  assert.deepStrictEqual(parseProfile('see you friday'), {});
});

test('after booking, Hassan asks for height, weight and email, then emails Faraz the profile', async () => {
  const slot = allSlots(cfg(), new Date(T0.getTime() + 30 * HOUR)).find(s => s.locationId === 'lab');
  const h = setup([{ reply: '', service: 'assessment', book: { slotId: slot.id, fullName: 'Ali Khan' } }]);
  await h.say('book it, Ali Khan');
  assert.ok(h.wa.sent.some(m => /height, weight and email/.test(m.body || '')), 'asked for profile details');
  await h.say("I'm 5'9 and 72kg");
  assert.match(h.wa.sent[h.wa.sent.length - 1].body, /Could you also send your email address\?/);
  await h.say('ali.khan@gmail.com');
  assert.match(h.wa.sent[h.wa.sent.length - 1].body, /profile is ready/);
  const lead = await h.store.getLead('923001234567');
  assert.deepStrictEqual({ h: lead.profile.heightCm, w: lead.profile.weightKg, e: lead.profile.email }, { h: 175, w: 72, e: 'ali.khan@gmail.com' });
  assert.ok(lead.profile.completedAt);
  assert.ok(h.alerts.some(a => /Profile details: Ali Khan/.test(a)));
  assert.strictEqual(lead.stage, 'booked');
});

// ── "Next week" means no nudges this week ───────────────────────────────────
test('lead says "will let u know but next week": no same-day/day-1/day-3 nudges, only day 7', async () => {
  const h = setup([
    { reply: 'I have Thursday at 7pm or Saturday at 6:30pm open. Which suits you best?', stage: 'slot_offered' },
    { reply: 'No problem. For next week, I have Monday at 7pm or Tuesday at 6:30pm open.', stage: 'slot_offered' }
  ]);
  await h.say('how much is the assessment?');
  await h.say('Will let u know but next week');
  h.advance(2.5 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  h.advance(22 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  h.advance(50 * HOUR); assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  const before = h.wa.sent.length;
  h.advance(84 * HOUR); await h.agent.followUpLead('923001234567');
  const lead = await h.store.getLead('923001234567');
  assert.ok(lead.followUpsSent.includes('day7'), 'day 7 check-in is the only one attempted');
  assert.ok(h.wa.sent.slice(0, before).every(m => !/lock one in|Quick one|quick question/.test(m.body || '')), 'no nudges before day 7');
});

// ── Selling before booking ──────────────────────────────────────────────────
test('playbook: explain and sell the goal before offering slots', () => {
  const { buildSystemPrompt } = require('./playbook');
  const p = buildSystemPrompt(cfg());
  assert.match(p, /Paint the dream state/);
  assert.match(p, /Never offer slots in the same message where you first explain/);
  assert.doesNotMatch(p, /Every message moves the person one step closer to choosing a time/);
  assert.doesNotMatch(p, /go straight to offering slots/);
});

test('nudges ask about their goal instead of pushing a slot', async () => {
  const h = setup([{ reply: 'What are you hoping to improve?', stage: 'qualified' }]);
  await h.say('hi');
  h.advance(3.5 * HOUR);
  assert.strictEqual(await h.agent.followUpLead('923001234567'), 'same_day');
  const last = h.wa.sent[h.wa.sent.length - 1];
  assert.match(last.body, /improve|training for|how it works/);
  assert.doesNotMatch(last.body, /lock one in|keep one of those times|check a time/);
});

test('form lead who never replied gets one follow-up template after a day', async () => {
  const c = cfg(); c.whatsapp.templates.formNudge = 'pp_form_nudge';
  const s = setup([], { cfg: c });
  await s.agent.formLead(parseLead(iqbalRaw));
  s.advance(12 * HOUR); assert.strictEqual(await s.agent.followUpLead('923365695777'), null);
  s.advance(13 * HOUR); assert.strictEqual(await s.agent.followUpLead('923365695777'), 'form_nudge');
  assert.strictEqual(s.wa.sent[s.wa.sent.length - 1].template, 'pp_form_nudge');
  s.advance(30 * HOUR); assert.strictEqual(await s.agent.followUpLead('923365695777'), null);
  assert.strictEqual(s.wa.sent.filter(m => m.template === 'pp_form_nudge').length, 1);
});


test('form follow-up batch: preview first, then sends the video template once, skips people who replied', async () => {
  const c = cfg(); c.whatsapp.templates.formNudge = 'pp_plateau_video'; c.whatsapp.formNudgeVars = 0;
  c.media = { ...c.media, formNudgeVideo: 'https://x.test/video-plateau.mp4' };
  const s = setup([{ reply: 'Hey! What are you training for?', stage: 'qualified' }], { cfg: c });
  await s.agent.formLead(parseLead(iqbalRaw));
  await s.say('hi there');            // this person replied: must be skipped
  s.advance(5 * 24 * HOUR);
  const preview = await s.agent.formNudgeBatch({ limit: 10 });
  assert.strictEqual(preview.preview, true);
  assert.strictEqual(preview.eligible, 1);
  assert.ok(!s.wa.sent.some(m => m.template === 'pp_plateau_video'));
  const r = await s.agent.formNudgeBatch({ limit: 10, send: true });
  assert.strictEqual(r.sent, 1);
  const msg = s.wa.sent.find(m => m.template === 'pp_plateau_video');
  assert.deepStrictEqual(msg.params, []);
  assert.strictEqual(msg.opts.headerVideo, 'https://x.test/video-plateau.mp4');
  assert.strictEqual((await s.agent.formNudgeBatch({ limit: 10, send: true })).sent, 0);
});

// ── sounding human (Dec 2026) ────────────────────────────────────────────────
const { cleanFirstName, humanize, splitMessages } = require('./rules');

test('names from WhatsApp profiles are cleaned up', () => {
  assert.strictEqual(cleanFirstName('Saaad._.Khan'), 'Saad');
  assert.strictEqual(cleanFirstName('huda'), 'Huda');
  assert.strictEqual(cleanFirstName("Esmikan's by Nehal"), '');
  assert.strictEqual(cleanFirstName('+15551745471'), '');
  assert.strictEqual(cleanFirstName('Iqbal Qadrijfhvw'), 'Iqbal');
});

test('replies lose em dashes and markdown, and split into short messages', async () => {
  assert.strictEqual(humanize('Friday 7pm or Saturday 6:30pm open—which works?'), 'Friday 7pm or Saturday 6:30pm open, which works?');
  assert.deepStrictEqual(splitMessages('one\n\ntwo\n\nthree\n\nfour'), ['one', 'two', 'three\nfour']);
  const h = setup([{ reply: 'It takes 30 mins and checks how each side of your body moves.\n\nYou get your Physical Card and a plan.\n\nWhat do you train?', stage: 'qualified' }]);
  await h.say('what is this?');
  assert.deepStrictEqual(h.wa.sent.map(x => x.body), ['It takes 30 mins and checks how each side of your body moves.', 'You get your Physical Card and a plan.', 'What do you train?']);
});

test('human pace: reply waits 1.5-4 min, shows typing, batches extra messages', async () => {
  const reads = [];
  const c = { ...cfg(), replyDelayMs: 6000, pace: { enabled: true, minDelayS: 0.05, maxDelayS: 0.05, batchS: 0.02 } };
  const h = setup([{ reply: 'Sure, it takes 30 mins.', stage: 'qualified' }], { cfg: c });
  h.wa.markRead = async (cf, id, typing) => { reads.push({ id, typing }); };
  const agent2 = createAgent({ cfg: c, store: h.store, wa: h.wa, brain: h.brain, now: h.now, alert: async () => {}, log: { error() {} }, sleep: async () => {} });
  await agent2.handleInbound({ id: 'm1', from: '923001234567', at: h.now(), type: 'text', text: 'hi' });
  await agent2.handleInbound({ id: 'm2', from: '923001234567', at: h.now(), type: 'text', text: 'what is it' });
  assert.strictEqual(h.wa.sent.length, 0, 'not instant ' + JSON.stringify(h.wa.sent));
  assert.strictEqual(reads.length, 0, 'no instant blue ticks');
  await new Promise(r => setTimeout(r, 150));
  assert.strictEqual(h.wa.sent.length, 1);
  assert.deepStrictEqual(reads[0], { id: 'm2', typing: true });
});

test('a bare "no" stops the nudges', async () => {
  const h = setup([{ reply: 'Hi, Hassan here from Peak Performance. Friday 7pm or Saturday 6:30pm?', stage: 'slot_offered' }, { reply: 'No problem. What do you train?', stage: 'qualified' }]);
  await h.say('price?');
  await h.say('No');
  h.advance(30 * HOUR);
  assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  h.advance(10 * HOUR);
  assert.strictEqual(await h.agent.followUpLead('923001234567'), null);
  assert.strictEqual(h.wa.sent.length, 2);
});

test('asked for photos with none set up: Faraz is told, no empty promise', async () => {
  const h = setup([]);
  const r = await h.say('Pictures');
  assert.strictEqual(r.action, 'handoff');
  assert.match(h.wa.sent[0].body, /Faraz/);
  assert.ok(h.alerts.some(a => /Hassan handed a chat/.test(a)));
});

test('asked for photos with photos set up: they are sent', async () => {
  const c = { ...cfg(), media: { labPhotos: ['https://x.test/media/lab-1.jpg', 'https://x.test/media/lab-2.jpg'], sample: [] } };
  const h = setup([], { cfg: c });
  h.wa.sendImage = async (cf, to, link) => { h.wa.sent.push({ to, image: link }); return 'img'; };
  const r = await h.say('pics?');
  assert.strictEqual(r.action, 'media');
  assert.strictEqual(h.wa.sent.filter(x => x.image).length, 2);
  assert.deepStrictEqual((await h.store.getLead('923001234567')).mediaSent, ['photos']);
});

test('browsing form leads are told to explain first', () => {
  const prompt = buildUserPrompt({ lead: { stage: 'qualified', fromForm: true, name: 'huda', formAnswers: [{ question: 'When would you like to come in?', answer: 'Just looking for now' }] }, messages: [], slots: [], now: T0 });
  assert.match(prompt, /BROWSING/);
  assert.match(prompt, /first name=Huda/);
  assert.match(buildSystemPrompt(cfg()), /EXPLAIN FIRST/);
});

test('first reply to a new lead emails the team once', async () => {
  const h = setup([{ reply: 'Hi, Hassan here from Peak Performance. What do you train?', stage: 'qualified' }, { reply: 'Nice. Friday 6pm or Saturday 6pm?', stage: 'slot_offered' }], { cfg: { ...cfg(), notifyNewLeads: true } });
  await h.say('hi'); await h.say('padel');
  assert.strictEqual(h.alerts.filter(a => /^New lead:/.test(a)).length, 1);
});

// ── lead score ──────────────────────────────────────────────────────────────
const { scoreLead } = require('./score');
test('lead score: DHA + OK with price + this week = A; far + browsing + silent = C', () => {
  const t = Date.parse('2026-12-07T10:00:00Z');
  const hot = { fromForm: true, stage: 'qualified', formAnswers: [
    { question: 'Which area do you live in?', answer: 'DHA' },
    { question: 'The assessment is PKR 8,000... Does that work for you?', answer: "Yes, i'd like to book" },
    { question: 'When would you like to come in?', answer: 'This week' }], messages: [] };
  assert.strictEqual(scoreLead(hot, t).grade, 'A');
  const cold = { fromForm: true, stage: 'qualified', lastOutboundAt: new Date(t - 72 * 3600e3), formAnswers: [
    { question: 'Which area do you live in?', answer: 'Other area' },
    { question: 'When would you like to come in?', answer: 'Just looking for now' }], messages: [{ by: 'hassan', text: 'hi', at: new Date(t - 72 * 3600e3) }] };
  assert.strictEqual(scoreLead(cold, t).grade, 'C');
  assert.strictEqual(scoreLead({ stage: 'booked' }, t).grade, 'A');
  const warm = { stage: 'qualified', lastInboundAt: new Date(t), messages: [{ by: 'lead', text: 'what times do you have tomorrow?', at: new Date(t) }] };
  assert.strictEqual(scoreLead(warm, t).grade, 'B');
});

test('nightly report: once a day after 22:30 Karachi, lists today\'s chats with grades', async () => {
  const c = cfg(); c.dailyDigest = true; c.digestTime = '22:30';
  const h = setup([{ reply: 'Hi! What are you training for?', stage: 'qualified' }], { cfg: c, start: fromPkt(2026, 10, 26, 21, 0) });
  await h.say('hi, what times do you have?');
  assert.strictEqual(await h.agent.dailyDigest(), false);       // before 22:30
  h.advance(2 * HOUR);
  assert.strictEqual(await h.agent.dailyDigest(), true);
  assert.ok(h.alerts.some(a => /daily report: 1 chats, 1 new/.test(a)));
  assert.strictEqual(await h.agent.dailyDigest(), false);       // never twice the same day
});
