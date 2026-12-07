// Lead quality: A (call within the hour), B (warm), C (cold). Simple, explainable points.
const { HOUR } = require('./rules');

const ans = (lead, re) => (lead.formAnswers || []).find(a => re.test(a.question || ''))?.answer || '';
const leadTexts = (lead) => (lead.messages || []).filter(m => m.by === 'lead').map(m => String(m.text || ''));

const scoreLead = (lead, nowMs = Date.now()) => {
  const reasons = [];
  let pts = 0;
  const add = (n, why) => { pts += n; reasons.push(`${n > 0 ? '+' : ''}${n} ${why}`); };

  if (lead.stage === 'booked') return { grade: 'A', points: 99, reasons: ['Booked'] };
  if (lead.stage === 'lost' || lead.notInterested) return { grade: 'C', points: -9, reasons: ['Not interested'] };

  // Form answers
  const area = ans(lead, /area|live/i);
  if (area) {
    if (/dha|defen[cs]e|clifton|khayaban|bath island/i.test(area)) add(3, `near the lab (${area})`);
    else if (/pechs|saddar|karsaz|shahra|tariq/i.test(area)) add(1, `nearby (${area})`);
    else add(-1, `far (${area})`);
  }
  const price = ans(lead, /pkr|price|cost|work for you/i);
  if (price) {
    if (/yes|book|ok|fine/i.test(price)) add(2, 'OK with the price');
    else if (/no|expensive|too much/i.test(price)) add(-2, 'price is a problem');
    else add(0, `price: ${price}`);
  }
  const when = ans(lead, /when/i);
  if (when) {
    if (/this week|today|tomorrow|asap/i.test(when)) add(3, 'wants to come this week');
    else if (/next|2 weeks|two weeks|month/i.test(when)) add(1, 'within 2 weeks');
    else if (/just|browsing|looking|not right now|later/i.test(when)) add(-2, 'just browsing');
  }

  // Behaviour
  const texts = leadTexts(lead);
  if (lead.lastInboundAt) {
    add(2, 'replied');
    const firstOut = (lead.messages || []).find(m => m.by !== 'lead' && m.by !== 'system');
    const firstIn = (lead.messages || []).find(m => m.by === 'lead');
    if (!lead.fromForm && firstIn && (!firstOut || new Date(firstIn.at) <= new Date(firstOut.at))) add(1, 'messaged us first');
    else if (firstOut && firstIn && new Date(firstIn.at) - new Date(firstOut.at) < 6 * HOUR) add(1, 'replied fast');
  } else if (lead.lastOutboundAt && nowMs - new Date(lead.lastOutboundAt).getTime() > 48 * HOUR) {
    add(-2, 'no reply in 2+ days');
  }
  const all = texts.join(' \n ');
  if (/slot|time|when|available|book|kab|timing|tomorrow|today|morning|evening|weekend/i.test(all)) add(2, 'asked about times/booking');
  else if (/price|cost|fee|kitne|charges|how much|kitna/i.test(all)) add(1, 'asked the price');
  if ((lead.messages || []).some(m => m.by === 'lead' && (m.kind === 'voice' || m.kind === 'audio'))) add(1, 'sent a voice note');
  if (lead.mentionedPain) add(1, 'has pain/injury');
  if (lead.stage === 'slot_offered') add(1, 'was offered slots');

  const grade = pts >= 6 ? 'A' : pts >= 3 ? 'B' : 'C';
  return { grade, points: pts, reasons };
};

const GRADE_NOTE = { A: 'A lead: call within the hour', B: 'B lead: warm', C: 'C lead: cold' };

module.exports = { scoreLead, GRADE_NOTE };
