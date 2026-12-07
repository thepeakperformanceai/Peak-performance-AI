// Hassan — the PeakPerformance WhatsApp sales agent.
// Every setting lives here and can be overridden with an environment variable,
// so changing prices, slots or limits never needs a code change.

const num = (v, d) => (v === undefined || v === '' || isNaN(Number(v)) ? d : Number(v));
const bool = (v, d) => (v === undefined || v === '' ? d : String(v).toLowerCase() === 'true');
const json = (v, d) => {
  if (!v) return d;
  try { return JSON.parse(v); } catch (e) {
    console.warn(`[hassan] could not parse JSON setting, using default: ${e.message}`);
    return d;
  }
};

// Services Hassan is allowed to sell, with their list prices (PKR).
// Hassan may only ever quote these numbers.
const DEFAULT_SERVICES = {
  assessment:       { label: 'Full Body Assessment',              price: 8000,  bookable: true  },
  physio:           { label: 'Physiotherapy session',             price: 3000,  bookable: true  },
  older_adult_lab:  { label: 'Balance & Movement Check (older adults)', price: 6000, bookable: true },
  older_adult_home: { label: 'Home visit for older adults',       price: 10000, bookable: false }
};

// Where and when Hassan can book. days: 0=Sun … 6=Sat. Times are Karachi time.
// Open Monday to Saturday, 6pm to 10pm (last 30-minute slot starts 9:30pm). Closed Sundays.
const DEFAULT_LOCATIONS = [
  { id: 'lab', label: 'Peak Performance Lab, Khayaban-e-Rahat', days: [1, 2, 3, 4, 5, 6], start: '18:00', end: '22:00' }
];

// Lab photos and sample files: from env links, else any matching file in assets/hassan-media.
const MEDIA_DIR = require('path').join(__dirname, '..', 'assets', 'hassan-media');
const mediaConfig = () => {
  const base = `${String(process.env.HASSAN_PUBLIC_URL || 'https://backend.peakaiperformance.com').replace(/\/$/, '')}/api/whatsapp/webhook/media/`;
  const list = (v) => String(v || '').split(',').map(s => s.trim()).filter(Boolean);
  let files = [];
  try { files = require('fs').readdirSync(MEDIA_DIR).sort(); } catch (_) { /* no folder */ }
  const local = (re) => files.filter(f => re.test(f)).map(f => base + encodeURIComponent(f));
  return {
    dir: MEDIA_DIR,
    labPhotos: list(process.env.HASSAN_LAB_PHOTOS).length ? list(process.env.HASSAN_LAB_PHOTOS) : local(/^lab[^/]*\.(jpe?g|png)$/i).slice(0, 4),
    sample: list(process.env.HASSAN_SAMPLE_MEDIA).length ? list(process.env.HASSAN_SAMPLE_MEDIA) : local(/^sample[^/]*\.(jpe?g|png|pdf)$/i).slice(0, 3),
    // Video for the form follow-up template's header (e.g. the plateau video).
    formNudgeVideo: process.env.HASSAN_TPL_FORM_NUDGE_VIDEO || local(/^video[^/]*\.mp4$/i)[0] || ''
  };
};

const config = () => ({
  enabled: bool(process.env.HASSAN_ENABLED, false),

  // FREE MODE: Hassan only sends messages that cost nothing:
  //  - any reply while the 24h customer-service window is open (counts toward
  //    Meta's 1,000 free service messages a month, unless it's an ad lead),
  //  - follow-up templates only inside an ad lead's free entry-point window.
  freeMode: bool(process.env.HASSAN_FREE_MODE, true),
  freeServiceMessagesPerMonth: num(process.env.HASSAN_FREE_SERVICE_LIMIT, 1000),
  serviceWarnAt: num(process.env.HASSAN_SERVICE_WARN_AT, 900),
  // Click-to-WhatsApp ad free window, in hours (Meta: up to 7 days).
  adFreeWindowHours: num(process.env.HASSAN_AD_FREE_WINDOW_HOURS, 168),

  whatsapp: {
    token: process.env.WHATSAPP_TOKEN,
    phoneNumberId: process.env.WHATSAPP_PHONE_NUMBER_ID,
    appSecret: process.env.WHATSAPP_APP_SECRET,
    verifyToken: process.env.WHATSAPP_VERIFY_TOKEN,
    apiVersion: process.env.WHATSAPP_API_VERSION || 'v21.0',
    // What the opening template says ({{1}} = first name), so the chat history and Hassan see it.
    openText: process.env.HASSAN_TPL_OPEN_TEXT || "Hi {{1}}, Hassan here from Peak Performance. Following up on your interest in a session at our lab in Khayaban-e-Rahat. Would you like me to share this week's available slots?",
    templateLanguage: process.env.HASSAN_TEMPLATE_LANGUAGE || 'en',
    templates: {
      day3: process.env.HASSAN_TPL_DAY3 || '',
      day7: process.env.HASSAN_TPL_DAY7 || '',
      reminder: process.env.HASSAN_TPL_REMINDER || '',
      open: process.env.HASSAN_TPL_OPEN || 'pp_open',
      // Sent to people who fill a Meta lead form. Falls back to the opening template.
      form: process.env.HASSAN_TPL_FORM || '',
      // Second message, a day later, to form leads who never replied to the opener.
      formNudge: process.env.HASSAN_TPL_FORM_NUDGE || ''
    },
    formNudgeText: process.env.HASSAN_TPL_FORM_NUDGE_TEXT || '',
    // How many {{n}} variables the form follow-up body has (0 = none, 1 = first name).
    formNudgeVars: Number(process.env.HASSAN_TPL_FORM_NUDGE_VARS ?? 1),
    // Does the form follow-up template have a video header? (on by default when a video is available)
    formNudgeHasVideo: process.env.HASSAN_TPL_FORM_NUDGE_HAS_VIDEO !== 'false',
    // What the form template says ({{1}} = first name). Only used if HASSAN_TPL_FORM is set.
    formText: process.env.HASSAN_TPL_FORM_TEXT || ''
  },

  // Free guide sent to people who say they're not interested.
  freeGuide: {
    enabled: bool(process.env.HASSAN_FREE_GUIDE, true),
    // Public link Meta downloads the PDF from. Default: served by this backend.
    url: process.env.HASSAN_FREE_GUIDE_URL || `${String(process.env.HASSAN_PUBLIC_URL || 'https://backend.peakaiperformance.com').replace(/\/$/, '')}/api/whatsapp/webhook/free-guide.pdf`,
    file: process.env.HASSAN_FREE_GUIDE_FILE || require('path').join(__dirname, '..', 'assets', 'guides', 'Peak-Performance-Mobility-Guide.pdf'),
    filename: process.env.HASSAN_FREE_GUIDE_FILENAME || 'Peak Performance Mobility Guide.pdf',
    caption: process.env.HASSAN_FREE_GUIDE_CAPTION || 'Peak Performance Mobility Guide'
  },

  // Meta lead forms: Hassan messages everyone who fills one.
  leadForms: {
    enabled: bool(process.env.HASSAN_FORM_LEADS, true),
    token: process.env.META_LEADS_TOKEN || '',
    pageId: process.env.META_PAGE_ID || '',
    // Optional: only these forms (comma-separated IDs). Empty = every active form on the Page.
    formIds: String(process.env.META_LEAD_FORM_IDS || '').split(',').map(s => s.trim()).filter(Boolean),
    pollMinutes: num(process.env.HASSAN_FORM_POLL_MINUTES, 2),
    // How far back to look for submissions Hassan hasn't messaged yet.
    lookbackHours: num(process.env.HASSAN_FORM_LOOKBACK_HOURS, 24)
  },

  gemini: {
    key: process.env.HASSAN_GEMINI_API_KEY || process.env.GEMINI_API_KEY,
    // Tried in order; a model Google has retired (404) is skipped.
    models: [...new Set([process.env.HASSAN_GEMINI_MODEL, 'gemini-3.6-flash', 'gemini-flash-lite-latest', 'gemini-flash-latest', process.env.GEMINI_MODEL].filter(Boolean))],
    retryDelaysMs: [1500], // when Google is busy (429/500/503), one quick retry, then the next model
    timeoutMs: num(process.env.HASSAN_GEMINI_TIMEOUT_MS, 12000)
  },

  alertEmail: process.env.HASSAN_ALERT_EMAIL || '',
  // Email the team the first exchange with every new lead.
  notifyNewLeads: bool(process.env.HASSAN_NOTIFY_NEW_LEADS, true),
  dailyDigest: bool(process.env.HASSAN_DAILY_DIGEST, true),          // nightly report email
  digestTime: process.env.HASSAN_DIGEST_TIME || '22:30',              // Karachi time

  services: json(process.env.HASSAN_SERVICES, DEFAULT_SERVICES),
  locations: json(process.env.HASSAN_LOCATIONS, DEFAULT_LOCATIONS),
  slotMinutes: num(process.env.HASSAN_SLOT_MINUTES, 30),
  clientsPerSlot: num(process.env.HASSAN_CLIENTS_PER_SLOT, 1),
  minHoursAhead: num(process.env.HASSAN_MIN_HOURS_AHEAD, 2),
  bookingDaysAhead: num(process.env.HASSAN_BOOKING_DAYS_AHEAD, 7),
  slotsToOffer: num(process.env.HASSAN_SLOTS_TO_OFFER, 64),
  paymentNote: process.env.HASSAN_PAYMENT_NOTE || 'Payment is at the lab on the day.',

  contactNumber: process.env.HASSAN_CONTACT_NUMBER || '+92 303 901 9991',
  // Real Google Maps link for the lab. Hassan may share ONLY this link.
  mapsLink: process.env.HASSAN_MAPS_LINK || '',
  // Wait this long after a message so quick back-to-back messages get one reply.
  // (Only used when human pace is off. 0 = reply instantly, no typing pauses.)
  replyDelayMs: num(process.env.HASSAN_REPLY_DELAY_MS, 6000),

  // Human pace: reply after a random 1.5-4 minutes, read the message just before
  // answering, show "typing…", and send long answers as 2-3 short messages.
  pace: {
    enabled: bool(process.env.HASSAN_HUMAN_PACE, true),
    minDelayS: num(process.env.HASSAN_REPLY_MIN_S, 90),
    maxDelayS: num(process.env.HASSAN_REPLY_MAX_S, 240),
    // If they send another message while we wait, answer at least this long after it.
    batchS: num(process.env.HASSAN_REPLY_BATCH_S, 30)
  },

  // Lab photos and a sample report/card Hassan can send when asked.
  // Put the files in backend/assets/hassan-media (lab-1.jpg, lab-2.jpg, sample-card.jpg, sample-report.pdf…)
  // or list public links in HASSAN_LAB_PHOTOS / HASSAN_SAMPLE_MEDIA (comma-separated).
  media: mediaConfig(),

  // Google Calendar (optional): bookings are added, cancellations removed,
  // and anything else in the calendar blocks that time.
  calendarId: process.env.GOOGLE_CALENDAR_ID || '',
  serviceAccountJson: process.env.GOOGLE_SERVICE_ACCOUNT_JSON || ''
});

module.exports = { config, DEFAULT_SERVICES, DEFAULT_LOCATIONS };
