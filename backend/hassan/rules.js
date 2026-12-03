// Hard rules that do NOT depend on the AI. They run before and after Gemini,
// so a bad or creative AI reply can never reach a client.

const HOUR = 60 * 60 * 1000;

// ── Inbound checks (run before the AI) ───────────────────────────────────────

// Medical: Hassan notes it and steers them to a physio assessment. English + Roman Urdu.
const MEDICAL = /\b(pain|painful|hurts?|hurting|surgery|surgeries|operation|fracture[ds]?|sprain(ed)?|torn|tear in|dislocat\w*|medication|medicines?|painkillers?|dard|chot|takleef|sujan|swelling|swollen)\b/i;

// Price pushback: Hassan says the price is fixed (no handoff).
const PRICE = /\b(discount|cheaper|kam kar\w*|kam ho\w*|kam hoga|sasta|mehe?nga|mahanga|expensive|too much|zyada hai|deal|package|best price|last price|final price|concession|rate kam)\b/i;

// Partnerships, wanting a person, unhappy: always goes to Faraz.
const FARAZ = /\b(partnership|collab\w*|sponsor\w*|refund|complain\w*|complaint|scam|fraud|talk to (a |someone|somebody|faraz|the owner|manager)|call me|phone kar\w*|manager|owner)\b/i;

// "Am I talking to a bot?" — answered honestly, without a handoff.
const BOT_CHECK = /\b(are you (a )?(bot|robot|real|human|ai)|is this (a )?(bot|robot|real person|human|ai)|bot ho|real (person|insaan)|insaan ho|machine ho|automated)\b/i;

// Not interested / not now: Hassan sends the free guide and stops following up.
const NOT_INTERESTED = /\b(not interested|no interest|not intrested|no thanks?|no thank you|nah thanks|not now|not right now|maybe later|some other time|not at the moment|don'?t need (it|this|that)|do not need|no need|not looking|not for me|stop (messaging|texting|sending)|unsubscribe|remove me|dont message|don'?t message|interest nahi|interested nahi|intrested nahi|nahi chahiye|nahin chahiye|zaroorat nahi|zarurat nahi|abhi nahi|phir kabhi|rehne do|rehnay do|mat bhejo)\b/i;

// Asking for lab photos or a sample report/card. "video call" is the online question, not this.
const MEDIA = /\b(pics?|pictures?|photos?|images?|tasveer\w*|tasweer\w*|sample( report| card)?|example report|demo report|report (sample|example))\b/i;

const detectIntent = (text = '') => {
  if (FARAZ.test(text)) return { handoff: 'faraz', reason: 'Partnership, complaint or asked for a person' };
  const out = {};
  if (PRICE.test(text)) out.pricePushback = true;
  if (MEDICAL.test(text)) out.medical = true;
  if (!out.pricePushback && !out.medical && NOT_INTERESTED.test(text)) out.notInterested = true;
  if (!out.pricePushback && !out.medical && !out.notInterested && BOT_CHECK.test(text)) out.botCheck = true;
  if (!out.notInterested && MEDIA.test(text) && !/video call/i.test(text)) {
    out.media = /\b(sample|example|demo|report)\b/i.test(text) ? 'sample' : 'photos';
  }
  return out;
};

// ── Outbound checks (run on every AI reply) ──────────────────────────────────

const BANNED = [
  { re: /\b(vald|humantrak|human trak|dynamo|forcedecks|force decks|nordbord)\b/i, why: 'named an equipment brand' },
  { re: /\b(discount|% ?off|promo|coupon|guarantee\w*|money.?back)\b/i, why: 'offered a discount or guarantee' },
  { re: /\b(diagnos\w*|you (probably |likely )?have (a |an )?(tear|sprain|injury|condition))\b/i, why: 'gave a diagnosis' },
  { re: /\brebuild\b/i, why: 'sold the Rebuild plan' },
  { re: /\b(i am|i'm) (a )?(real )?(human|person|insaan)\b/i, why: 'claimed to be human' }
];

// Every money amount in a reply must be one of our list prices.
const MONEY = /(?:pkr|rs\.?|rupees?)\s*([\d,]{3,})|([\d,]{3,})\s*(?:pkr|rs\b|rupees?)|\b(\d{1,3}(?:,\d{3})+)\b/gi;

const amountsIn = (text) => {
  const out = [];
  let m;
  MONEY.lastIndex = 0;
  while ((m = MONEY.exec(text)) !== null) {
    const raw = (m[1] || m[2] || m[3] || '').replace(/,/g, '');
    if (raw) out.push(Number(raw));
  }
  return out;
};

const checkReply = (reply, cfg) => {
  const problems = [];
  if (typeof reply !== 'string' || !reply.trim()) return ['empty reply'];
  if (reply.length > 700) problems.push('reply too long');
  for (const b of BANNED) if (b.re.test(reply)) problems.push(b.why);

  const allowed = new Set(Object.values(cfg.services).map(s => Number(s.price)));
  for (const a of amountsIn(reply)) {
    if (!allowed.has(a)) problems.push(`quoted a price that isn't on the list (${a})`);
  }

  const links = reply.match(/\bhttps?:\/\/[^\s)]+|\bwww\.[^\s)]+|\b[a-z0-9-]+\.(?:com|pk|net|org|io|app|gl|ly|me|link|co)\/[^\s)]*/gi) || [];
  const clean = (u) => String(u).replace(/[.,!?]+$/, '').split('?')[0].replace(/\/$/, '').replace(/^https?:\/\//, '').toLowerCase();
  const okLink = (u) => !!cfg.mapsLink && clean(u) === clean(cfg.mapsLink);
  for (const u of links) if (!okLink(u)) problems.push(`shared a link that isn't ours (${u})`);

  if (/\bonline\b/i.test(reply) && !/\b(not|no|nahi|nahin|in[- ]person)\b/i.test(reply)) {
    problems.push('suggested the assessment is online');
  }
  return problems;
};

// Extra check when the lead mentioned pain or injury: the reply must send them
// to our physio and must not give any treatment advice.
const ADVICE = /\b(ice it|ice pack|apply ice|heat pack|rest it|stretch(es|ing)?|painkillers?|ibuprofen|panadol|brufen|paracetamol|massage it|you should (do|try|avoid)|try (doing|some)|it('s| is) (probably|likely|just))\b/i;
const checkMedicalReply = (reply) => {
  const problems = [];
  if (!/\b(physio|physiotherapist|physical therapist|physiotherapy)\b/i.test(reply || '')) problems.push('did not send them to our physio for an assessment');
  if (ADVICE.test(reply || '')) problems.push('gave treatment advice');
  return problems;
};

// Price pushback: the reply must say the price is fixed (and never discount).
const checkFixedPriceReply = (reply) =>
  /\b(fix|fixed|same (price )?for everyone|standard price)\b/i.test(reply || '') ? [] : ['did not say the price is fixed'];

// A bare "no" / "nahi": stop nudging. (Not the free guide: it may just answer a question.)
const BARE_NO = /^\s*(no+|nope|nah|na|nai|nahi|nahin|nhi|no (sir|bro|bhai|thanks?)|not really)\s*[.!]*\s*$/i;

// WhatsApp profile and form names -> a first name we can say out loud, or ''.
// "Saaad._.Khan" -> "Saad", "huda" -> "Huda", "Esmikan's by Nehal" -> '' (a business).
const BUSINESS = /('s\b|\b(by|store|shop|official|clothing|studio|traders?|enterprises?|collection|boutique|salon|ltd|pvt|services|solutions|agency|brand|foods?|kitchen|cafe)\b)/i;
const cleanFirstName = (raw) => {
  const s = String(raw || '').trim();
  if (!s || BUSINESS.test(s)) return '';
  const token = s.split(/[\s._\-|/@,]+/u).find(t => /\p{L}/u.test(t)) || '';
  let w = (token.match(/^\p{L}+/u) || [''])[0].replace(/(\p{L})\1{2,}/gu, '$1$1');
  if ([...w].length < 2 || [...w].length > 15) return '';
  if (/^[a-z]+$/i.test(w)) w = w[0].toUpperCase() + w.slice(1).toLowerCase();
  return w;
};

// Strip what gives a bot away: em dashes, markdown bold, bullet lists.
const humanize = (text = '') => String(text)
  .replace(/\s*[—–]\s*/g, ', ')
  .replace(/\*\*?([^*]+)\*\*?/g, '$1')
  .replace(/^\s*[-•]\s+/gm, '')
  .replace(/,\s*([.!?])/g, '$1')
  .trim();

// Split a reply into at most 3 WhatsApp messages at blank lines.
const splitMessages = (text = '', max = 3) => {
  const parts = String(text).split(/\n\s*\n/).map(p => p.trim()).filter(Boolean);
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join('\n')];
};

// ── WhatsApp windows (what is free to send) ──────────────────────────────────

// 24h customer-service window: free-form messages allowed.
const serviceWindowOpen = (lead, now) =>
  !!lead.lastInboundAt && now - new Date(lead.lastInboundAt).getTime() < 24 * HOUR;

// Click-to-WhatsApp ad free entry-point window: all messages free.
const adWindowOpen = (lead, now, cfg) =>
  !!lead.fromAd && !!lead.adEntryAt &&
  now - new Date(lead.adEntryAt).getTime() < cfg.adFreeWindowHours * HOUR;

// Profile details from a free-text reply: height, weight, email.
// Understands 5'9 / 5 ft 9 / 5.9 ft / 175 cm / 1.75 m, 72 kg / 160 lbs, and bare numbers (140-220 = cm, 35-135 = kg).
const parseProfile = (text = '') => {
  let t = ` ${String(text).toLowerCase()} `;
  const out = {};
  const em = text.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (em) { out.email = em[0].toLowerCase(); t = t.replace(em[0].toLowerCase(), ' '); }
  let m;
  if ((m = t.match(/(\d)\.(\d{1,2})\s*(?:ft|feet|foot)/))) {
    const cm = Math.round((+m[1] * 12 + +m[2]) * 2.54); if (cm >= 120 && cm <= 230) out.heightCm = cm; t = t.replace(m[0], ' ');
  } else if ((m = t.match(/(\d)\s*(?:'|’|ft|feet|foot)\s*(1[01](?!\d)|\d(?!\d))?\s*(?:"|”|''|in|inch|inches)?/))) {
    const cm = Math.round((+m[1] * 12 + (+m[2] || 0)) * 2.54); if (cm >= 120 && cm <= 230) out.heightCm = cm; t = t.replace(m[0], ' ');
  } else if ((m = t.match(/(\d{3})\s*(?:cm|cms|centimet)/))) {
    if (+m[1] >= 120 && +m[1] <= 230) out.heightCm = +m[1]; t = t.replace(m[0], ' ');
  } else if ((m = t.match(/\b(1[.,]\d{1,2})\s*(?:m|meter|metre)s?\b/))) {
    const cm = Math.round(parseFloat(m[1].replace(',', '.')) * 100); if (cm >= 120 && cm <= 230) out.heightCm = cm; t = t.replace(m[0], ' ');
  }
  if ((m = t.match(/(\d{2,3}(?:\.\d)?)\s*(?:kg|kgs|kilo|kilos|kilograms?)\b/))) {
    const kg = parseFloat(m[1]); if (kg >= 25 && kg <= 250) out.weightKg = kg; t = t.replace(m[0], ' ');
  } else if ((m = t.match(/(\d{2,3}(?:\.\d)?)\s*(?:lb|lbs|pounds?)\b/))) {
    const kg = Math.round(parseFloat(m[1]) * 0.4536 * 10) / 10; if (kg >= 25 && kg <= 250) out.weightKg = kg; t = t.replace(m[0], ' ');
  }
  for (const n of (t.match(/\b\d{2,3}(?:\.\d)?\b/g) || []).map(Number)) {
    if (!out.heightCm && n >= 140 && n <= 220) out.heightCm = n;
    else if (!out.weightKg && n >= 35 && n <= 135) out.weightKg = n;
  }
  return out;
};

module.exports = { parseProfile, detectIntent, cleanFirstName, humanize, splitMessages, BARE_NO, checkReply, checkMedicalReply, checkFixedPriceReply, amountsIn, serviceWindowOpen, adWindowOpen, HOUR };
