// Meta lead forms (Instant Forms): fetch new form submissions so Hassan can
// message every person who fills a form, not only people who message first.
//
// Needs META_LEADS_TOKEN (a token with leads_retrieval for the Facebook Page)
// and ideally META_PAGE_ID. If the token is a user/system-user token, we swap it
// for the Page's own token using META_PAGE_ID.
const axios = require('axios');

const graph = (cfg) => axios.create({
  baseURL: `https://graph.facebook.com/${cfg.whatsapp.apiVersion}`,
  timeout: 20000
});

let pageTokenCache = null; // { forToken, token }
const pageToken = async (cfg) => {
  const lf = cfg.leadForms;
  if (!lf.pageId) return lf.token;
  if (pageTokenCache && pageTokenCache.forToken === lf.token) return pageTokenCache.token;
  try {
    const r = await graph(cfg).get(`/${lf.pageId}`, { params: { fields: 'access_token', access_token: lf.token } });
    const token = r.data?.access_token || lf.token;
    pageTokenCache = { forToken: lf.token, token };
    return token;
  } catch (_) {
    return lf.token; // it may already be a Page token
  }
};

// Active lead forms on the Page (or the ones listed in META_LEAD_FORM_IDS).
const formIds = async (cfg) => {
  if (cfg.leadForms.formIds.length) return cfg.leadForms.formIds;
  const token = await pageToken(cfg);
  const path = cfg.leadForms.pageId ? `/${cfg.leadForms.pageId}/leadgen_forms` : '/me/leadgen_forms';
  const r = await graph(cfg).get(path, { params: { fields: 'id,name,status', limit: 100, access_token: token } });
  return (r.data?.data || []).filter(f => !f.status || f.status === 'ACTIVE').map(f => f.id);
};

// Submissions to one form since a unix time (seconds), oldest first.
const leadsSince = async (cfg, formId, sinceSec) => {
  const token = await pageToken(cfg);
  const out = [];
  let url = `/${formId}/leads`;
  let params = {
    fields: 'id,created_time,field_data',
    filtering: JSON.stringify([{ field: 'time_created', operator: 'GREATER_THAN', value: sinceSec }]),
    limit: 100,
    access_token: token
  };
  for (let page = 0; page < 10 && url; page++) {
    const r = await graph(cfg).get(url, { params });
    out.push(...(r.data?.data || []));
    const next = r.data?.paging?.next;
    url = next || null; params = undefined;
  }
  return out.sort((a, b) => new Date(a.created_time) - new Date(b.created_time));
};

// "which_area_do_you_live_in?" -> "Which area do you live in?"
const tidy = (s) => {
  const t = String(s || '').replace(/_/g, ' ').replace(/\s+/g, ' ').trim();
  return t.charAt(0).toUpperCase() + t.slice(1);
};

const NAME_KEYS = new Set(['full_name', 'name', 'first_name', 'last_name']);
const isPhoneKey = (k) => /phone|whats\s*app|whatsapp|mobile|number/i.test(k);
const isEmailKey = (k) => /e-?mail/i.test(k);

// Meta's field_data -> { id, createdAt, name, phone, email, answers: [{question, answer}] }
const parseLead = (raw) => {
  const fields = (raw.field_data || []).map(f => ({ key: String(f.name || ''), value: (f.values || []).join(', ') }));
  const get = (k) => fields.find(f => f.key.toLowerCase() === k)?.value || '';
  const name = get('full_name') || get('name') || [get('first_name'), get('last_name')].filter(Boolean).join(' ');

  // Prefer a WhatsApp-labelled field, then any phone field.
  const phoneField = fields.find(f => /whats\s*app|whatsapp/i.test(f.key) && /\d{6,}/.test(f.value.replace(/\D/g, '')))
    || fields.find(f => isPhoneKey(f.key) && /\d{6,}/.test(f.value.replace(/\D/g, '')));

  const answers = fields
    .filter(f => !NAME_KEYS.has(f.key.toLowerCase()) && f !== phoneField && !isEmailKey(f.key) && f.value)
    .map(f => ({ question: tidy(f.key), answer: tidy(f.value) }));

  return {
    id: String(raw.id),
    createdAt: raw.created_time ? new Date(raw.created_time) : null,
    name: name.trim(),
    phone: phoneField ? phoneField.value : '',
    email: fields.find(f => isEmailKey(f.key))?.value || '',
    answers
  };
};

module.exports = { formIds, leadsSince, parseLead, tidy };
