// Gentle Procedures dashboard data API (Vercel serverless function).
// GET /api/data?id=<dataset>  ->  { updated, cols: [...], rows: [[...], ...] }
// Ad data comes live from the Windsor.ai REST API (WINDSOR_API_KEY), lead-quality data from the
// GENTLE_PROCEDURES_WEBSITE_LEADS Google Sheet. Keys never reach the browser, and the lead sheet is
// returned only as counts (no names, phone numbers or emails). Responses are cached at Vercel's edge for 1 hour.

import crypto from 'node:crypto';

const META_ACCOUNT = '1756359162461117';     // Meta Ads: Gentle Procedures Clinic
const GOOGLE_ACCOUNT = '683-144-8643';        // Google Ads: Gentle Procedures Clinic UAE NCC
const START = '2026-10-01';                   // first date shown in the dashboard
const TZ_OFFSET_HOURS = 4;                    // dates are counted in UAE time (UTC+4)

// Lead sheet: GENTLE_PROCEDURES_WEBSITE_LEADS. Tab name -> gid (used by the public-CSV fallback)
const SHEET_ID = process.env.LEADS_SHEET_ID || '1HkmYwNahCDMoUIEIaGo-yRcTqLw8c6DT0NCFJjYxQNc';
const LEAD_TABS = [
  { tab: 'Contact Form', gid: '0', channel: 'Website form' },
  { tab: 'Contact Form AR', gid: '1022444121', channel: 'Website form' },
  { tab: 'Call Leads', gid: '1526219856', channel: 'Phone call' },
  { tab: 'Convo AI Leads', gid: '993849478', channel: 'WhatsApp' },
];

// Meta results: WhatsApp conversations started and calls placed
const META_WA = 'actions_onsite_conversion_messaging_conversation_started_7d';
const META_CALL = 'actions_click_to_call_native_call_placed';

// Google conversion actions -> dashboard columns (matched on the action name, case-insensitive).
// Uses ALL CONVERSIONS (primary + secondary), matching the "All conv." column in Google Ads: from 29 Oct 2026
// the account keeps only the Book a Visit form as primary; WhatsApp, phone and map clicks are secondary.
const CONV_METRIC = 'all_conversions';
const GOOGLE_CATS = [
  ['form', /form|submit|book a visit/i],
  ['wa', /whats\s*app/i],
  ['call', /phone|call/i],
  ['gmap', /google\s*map/i],
  ['amap', /apple\s*map/i],
  ['waze', /waze/i],
  ['email', /e-?mail/i],
];
const googleCat = (name) => { for (const [k, re] of GOOGLE_CATS) if (re.test(name || '')) return k; return /map|direction/i.test(name || '') ? 'gmap' : 'other'; };
const G_KEYS = ['form', 'wa', 'call', 'gmap', 'amap', 'waze', 'map', 'email', 'other'];

const ymd = (d) => d.toISOString().slice(0, 10);
const today = () => ymd(new Date(Date.now() + TZ_OFFSET_HOURS * 3600e3));
const addDays = (s, n) => { const d = new Date(s + 'T00:00:00Z'); d.setUTCDate(d.getUTCDate() + n); return ymd(d); };
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- Windsor.ai
async function windsor(connector, fields, { from = START, to, filter } = {}) {
  const u = new URL('https://connectors.windsor.ai/' + connector);
  u.searchParams.set('api_key', process.env.WINDSOR_API_KEY);
  u.searchParams.set('fields', fields.join(','));
  u.searchParams.set('date_from', from);
  u.searchParams.set('date_to', to || today());
  u.searchParams.set('select_accounts', connector === 'facebook' ? META_ACCOUNT : GOOGLE_ACCOUNT);
  if (filter) u.searchParams.set('filter', JSON.stringify(filter));
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await fetch(u);
    const text = await r.text();
    if (r.status === 429 || r.status >= 500) { await sleep(1500 * (attempt + 1)); continue; }
    let j;
    try { j = JSON.parse(text); } catch { throw new Error(`Windsor.ai ${r.status}: ${text.slice(0, 200)}`); }
    if (!r.ok || j.error) throw new Error(`Windsor.ai ${r.status}: ${JSON.stringify(j.error || j).slice(0, 300)}`);
    return Array.isArray(j) ? j : (j.data || []);
  }
  throw new Error('Windsor.ai is busy (rate limited); try again shortly');
}

// Meta: keep dims, rename result fields to wa / call, results = wa + call
const META_FIELDS = ['spend', 'impressions', 'clicks', 'link_clicks', META_WA, META_CALL];
async function meta(dims, extra = {}) {
  const rows = await windsor('facebook', ['date', ...dims, ...META_FIELDS], extra);
  return rows.map((r) => {
    const o = { date: r.date }; dims.forEach((k) => { o[k] = r[k] ?? null; });
    o.spend = r2(num(r.spend)); o.impressions = num(r.impressions); o.clicks = num(r.clicks); o.link_clicks = num(r.link_clicks);
    o.wa = num(r[META_WA]); o.call = num(r[META_CALL]); o.results = o.wa + o.call;
    return o;
  }).filter((o) => o.spend || o.impressions || o.results);
}

// Google: delivery rows joined with conversions split by conversion-action category
async function googleJoin(dims, extra = []) {
  const kf = (r) => JSON.stringify(['date', ...dims].map((d) => r[d] ?? null));
  const [deliv, conv] = await Promise.all([
    windsor('google_ads', ['date', ...dims, ...extra, 'spend', 'impressions', 'clicks']),
    windsor('google_ads', ['date', ...dims, 'conversion_action_name', CONV_METRIC]),
  ]);
  const out = new Map();
  const base = (r) => { const o = {}; ['date', ...dims, ...extra].forEach((d) => { o[d] = r[d] ?? null; }); Object.assign(o, { spend: 0, impressions: 0, clicks: 0, results: 0 }); G_KEYS.forEach((k) => { o[k] = 0; }); return o; };
  for (const r of deliv) {
    const k = kf(r); const o = out.get(k) || base(r);
    o.spend += num(r.spend); o.impressions += num(r.impressions); o.clicks += num(r.clicks);
    extra.forEach((d) => { if (r[d] != null) o[d] = r[d]; });
    out.set(k, o);
  }
  for (const r of conv) {
    const c = num(r[CONV_METRIC]); if (!c) continue;
    const k = kf(r); const o = out.get(k) || base(r);
    const cat = googleCat(r.conversion_action_name);
    o[cat] += c; if (['gmap', 'amap', 'waze'].includes(cat)) o.map += c; o.results += c; out.set(k, o);
  }
  return [...out.values()].map((o) => { o.spend = r2(o.spend); o.results = r3(o.results); G_KEYS.forEach((k) => { o[k] = r3(o[k]); }); return o; })
    .filter((o) => o.spend || o.impressions || o.results);
}
const recentOrActive = (rows) => { const cut = addDays(today(), -90); return rows.filter((r) => r.clicks > 0 || r.results > 0 || r.date >= cut); };

const META_UAE = { 'Abu Dhabi': 'Abu Dhabi', Dubai: 'Dubai', 'Emirate of Sharjah': 'Sharjah', 'Emirate of Ajman': 'Ajman', Fujairah: 'Fujairah', 'Ras al-Khaimah': 'Ras Al Khaimah', 'Umm al-Quwain': 'Umm Al Quwain' };
const GOOGLE_UAE_FIX = { 'Emirate of Umm Al Quwain': 'Umm Al Quwain' };

// ---------------------------------------------------------------- Lead sheet
// Access: a Google service account (GOOGLE_SERVICE_ACCOUNT_JSON, sheet shared with its email) keeps the
// sheet private. Without it, the sheet must be viewable by "anyone with the link" and is read as CSV.
async function googleToken() {
  const sa = JSON.parse(process.env.GOOGLE_SERVICE_ACCOUNT_JSON);
  const now = Math.floor(Date.now() / 1000);
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const head = b64({ alg: 'RS256', typ: 'JWT' });
  const claim = b64({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/spreadsheets.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 });
  const sig = crypto.createSign('RSA-SHA256').update(head + '.' + claim).sign(sa.private_key.replace(/\\n/g, '\n'), 'base64url');
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: head + '.' + claim + '.' + sig }) });
  const j = await r.json();
  if (!j.access_token) throw new Error('Google sign-in failed: ' + JSON.stringify(j).slice(0, 200));
  return j.access_token;
}
function parseCsv(text) {
  const rows = []; let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; } else cell += ch; continue; }
    if (ch === '"') q = true; else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n') { row.push(cell); rows.push(row); row = []; cell = ''; } else if (ch !== '\r') cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}
async function sheetTabs() {
  if (process.env.GOOGLE_SERVICE_ACCOUNT_JSON) {
    const token = await googleToken();
    const u = new URL(`https://sheets.googleapis.com/v4/spreadsheets/${SHEET_ID}/values:batchGet`);
    LEAD_TABS.forEach((t) => u.searchParams.append('ranges', `'${t.tab}'!A1:AF3000`));
    const r = await fetch(u, { headers: { authorization: 'Bearer ' + token } });
    const j = await r.json();
    if (!r.ok) throw new Error('Google Sheets ' + r.status + ': ' + JSON.stringify(j.error || j).slice(0, 200));
    return LEAD_TABS.map((t, i) => ({ ...t, values: (j.valueRanges[i] && j.valueRanges[i].values) || [] }));
  }
  return Promise.all(LEAD_TABS.map(async (t) => {
    const r = await fetch(`https://docs.google.com/spreadsheets/d/${SHEET_ID}/export?format=csv&gid=${t.gid}`, { redirect: 'follow' });
    const text = await r.text();
    if (!r.ok || /^\s*<!DOCTYPE html/i.test(text)) throw new Error('The lead sheet is not readable. Share it with the service account in GOOGLE_SERVICE_ACCOUNT_JSON, or set it to "anyone with the link can view".');
    return { ...t, values: parseCsv(text) };
  }));
}

const AR_MONTHS = { 'يناير': '01', 'فبراير': '02', 'مارس': '03', 'أبريل': '04', 'ابريل': '04', 'مايو': '05', 'يونيو': '06', 'يوليو': '07', 'أغسطس': '08', 'اغسطس': '08', 'سبتمبر': '09', 'أكتوبر': '10', 'اكتوبر': '10', 'نوفمبر': '11', 'ديسمبر': '12' };
const EN_MONTHS = { jan: '01', feb: '02', mar: '03', apr: '04', may: '05', jun: '06', jul: '07', aug: '08', sep: '09', oct: '10', nov: '11', dec: '12' };
function leadDate(v) {
  const s = String(v || '').trim(); if (!s) return null;
  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/); if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}`; // dd/mm/yyyy
  m = s.match(/^(\d{1,2})[\s-]+([^\s،,\d-]+)[\s،,-]+(\d{2,4})/);
  if (m) { const mo = AR_MONTHS[m[2]] || EN_MONTHS[m[2].slice(0, 3).toLowerCase()]; const y = m[3].length === 2 ? '20' + m[3] : m[3]; if (mo) return `${y}-${mo}-${m[1].padStart(2, '0')}`; }
  return null;
}
const statusOf = (v) => { const s = String(v || '').trim().toLowerCase(); if (s.startsWith('qualified')) return 'Qualified'; if (s.startsWith('unqualified') || s.startsWith('disqualified') || s.startsWith('not qualified')) return 'Disqualified'; if (s.startsWith('in process') || s.startsWith('in progress')) return 'In process'; return 'Not reviewed'; };
// Outcome: the first word(s) of Feedback ("Booked.", "Closed.", "Declined." …), else the last part of Follow Up
const OUTCOMES = [['booked', 'Booked'], ['declined', 'Declined'], ['call back', 'Call back later'], ['awaiting', 'Awaiting reply'], ['closed', 'Closed']];
function outcomeOf(feedback, followUp) {
  const f = String(feedback || '').trim().toLowerCase();
  for (const [k, v] of OUTCOMES) if (f.startsWith(k)) return v;
  const parts = String(followUp || '').split(',').map((x) => x.trim().toLowerCase()).filter(Boolean).slice(1);
  for (const p of parts) for (const [k, v] of OUTCOMES) if (p.startsWith(k)) return v;
  return 'Open';
}
function marketOf(phone) {
  const d = String(phone || '').replace(/\D/g, '');
  if (!d) return 'Unknown';
  if (d.startsWith('971') || /^0?5\d{8}$/.test(d) || /^0?[2-79]\d{7}$/.test(d)) return 'UAE';
  return 'International';
}
// Where a website-form lead came from, from its UTM tags / click ids
function sourceOf(r) {
  const src = String(r.utm_source || '').toLowerCase(), med = String(r.utm_medium || '').toLowerCase(), lp = String(r.landing_page || '').toLowerCase();
  if (r.gclid || /gclid=|gbraid=|wbraid=/.test(lp) || /paidsearch|pmax|google|adwords|cpc/.test(src)) return 'Google Ads';
  if (/paid|cpc|ads/.test(med) && /^(fb|facebook|ig|instagram|meta)/.test(src)) return 'Meta Ads';
  if (/^(fb|facebook|ig|instagram|meta)/.test(src) || /fbclid=/.test(lp)) return 'Organic social';
  if (src) return 'Other (' + src + ')';
  return 'Website (no tracking)';
}

async function leadRows() {
  const tabs = await sheetTabs();
  const agg = new Map();
  for (const t of tabs) {
    const [head = [], ...rows] = t.values;
    const H = head.map((h) => String(h || '').trim().toLowerCase());
    const col = (...names) => { for (const n of names) { const i = H.indexOf(n); if (i >= 0) return i; } return -1; };
    const iDate = col('date') >= 0 ? col('date') : 0;
    const iStatus = t.channel === 'Phone call' ? col('qualified', 'status') : col('status', 'qualified');
    const iFb = col('feedback'), iFu = col('follow up'), iPhone = col('phonenumber', 'phone number', 'phone');
    const iFirst = col('firstname', 'name'), iLast = col('lastname');
    const pick = (row, i) => (i >= 0 ? row[i] : '');
    const g = (row, name) => pick(row, col(name));
    for (const row of rows) {
      const date = leadDate(pick(row, iDate)); if (!date) continue;
      const nm = (String(pick(row, iFirst)) + ' ' + String(pick(row, iLast))).toLowerCase();
      if (/^test\b/.test(nm.trim())) continue; // internal test entries
      const form = t.channel === 'Website form';
      const rec = {
        date, channel: t.channel,
        source: form ? sourceOf({ gclid: g(row, 'gclid'), utm_source: g(row, 'utm_source'), utm_medium: g(row, 'utm_medium'), landing_page: g(row, 'landing_page') }) : 'Not captured',
        campaign: form ? (String(g(row, 'utm_campaign') || '').replace(/_+$/, '') || '(no campaign tag)') : '(not captured)',
        language: form ? (g(row, 'language') || (t.tab.endsWith('AR') ? 'Arabic' : 'Unknown')) : 'n/a',
        market: marketOf(pick(row, iPhone)),
        status: statusOf(pick(row, iStatus)),
        outcome: outcomeOf(pick(row, iFb), pick(row, iFu)),
      };
      const k = JSON.stringify(rec);
      const o = agg.get(k) || { ...rec, leads: 0 }; o.leads += 1; agg.set(k, o);
    }
  }
  return [...agg.values()].sort((a, b) => (a.date < b.date ? -1 : 1));
}

// ---------------------------------------------------------------- Datasets
const BUILDERS = {
  m_daily: () => meta(['campaign']),
  m_ads_daily: () => meta(['campaign', 'adset_name', 'ad_name', 'ad_id']),
  m_platform_daily: () => meta(['campaign', 'publisher_platform']),
  m_device_daily: () => meta(['campaign', 'impression_device']),
  m_gender_daily: () => meta(['campaign', 'gender']),

  // Reach is unique people, so it is pulled per preset window rather than per day
  m_reach: async () => {
    const t = today(), y = addDays(t, -1);
    const first = t.slice(0, 8) + '01';
    const lmEnd = addDays(first, -1), lmStart = lmEnd.slice(0, 8) + '01';
    const windows = { 7: [addDays(y, -6), y], 14: [addDays(y, -13), y], 30: [addDays(y, -29), y], 90: [addDays(y, -89), y], mtd: [first <= y ? first : y, y], lm: [lmStart, lmEnd], all: [START, y] };
    const levels = { account: ['account_name'], campaign: ['campaign'], adset: ['adset_name'], ad: ['adset_name', 'ad_name'] };
    const jobs = [];
    for (const [w, [from, to]] of Object.entries(windows)) {
      for (const [level, dims] of Object.entries(levels)) {
        jobs.push(windsor('facebook', [...dims, 'reach'], { from, to }).then((rows) => rows.map((r) => {
          const o = { window: w, start: from, end: to, level, reach: num(r.reach) };
          ['campaign', 'adset_name', 'ad_name'].forEach((k) => { if (r[k] != null) o[k] = r[k]; });
          return o;
        })));
      }
    }
    return (await Promise.all(jobs)).flat();
  },

  g_daily: async () => {
    const rows = await googleJoin(['campaign'], ['campaign_type']);
    const types = {}; rows.forEach((r) => { if (r.campaign_type) types[r.campaign] = r.campaign_type; });
    rows.forEach((r) => { r.campaign_type = r.campaign_type || types[r.campaign] || null; });
    return rows;
  },
  g_adgroups_daily: async () => {
    const [ag, asg] = await Promise.all([googleJoin(['campaign', 'ad_group_name']), googleJoin(['campaign', 'asset_group_name'])]);
    return [
      ...ag.filter((r) => r.ad_group_name).map((r) => ({ ...r, kind: 'Ad group' })),
      ...asg.filter((r) => r.asset_group_name).map(({ asset_group_name, ...r }) => ({ ...r, ad_group_name: asset_group_name, kind: 'Asset group' })),
    ];
  },
  g_ads_daily: async () => {
    const [ads, asg] = await Promise.all([googleJoin(['campaign', 'ad_group_name', 'ad_id']), googleJoin(['campaign', 'asset_group_name'])]);
    return recentOrActive([
      ...ads.filter((r) => r.ad_id),
      ...asg.filter((r) => r.asset_group_name).map(({ asset_group_name, ...r }) => ({ ...r, ad_group_name: asset_group_name, ad_id: 'ag:' + asset_group_name })),
    ]);
  },
  g_ad_labels: async () => {
    const [ads, asg] = await Promise.all([
      windsor('google_ads', ['campaign', 'ad_group_name', 'ad_id', 'ad_type', 'ad_responsive_search_ad_headlines', 'spend']),
      windsor('google_ads', ['campaign', 'asset_group_name', 'spend']),
    ]);
    const out = new Map();
    for (const r of ads) {
      if (!r.ad_id) continue;
      let label = null;
      try { const h = typeof r.ad_responsive_search_ad_headlines === 'string' ? JSON.parse(r.ad_responsive_search_ad_headlines) : r.ad_responsive_search_ad_headlines; if (h && h.length) label = h.slice(0, 2).map((x) => x.text).join(' | '); } catch { /* keep fallback */ }
      out.set(String(r.ad_id), { ad_id: String(r.ad_id), ad_name: label || String(r.ad_type || 'Ad').replace(/_/g, ' ').toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase()), ad_type: r.ad_type || null });
    }
    for (const r of asg) if (r.asset_group_name) out.set('ag:' + r.asset_group_name, { ad_id: 'ag:' + r.asset_group_name, ad_name: 'Asset group: ' + r.asset_group_name, ad_type: 'PERFORMANCE_MAX' });
    return [...out.values()];
  },
  g_keywords_daily: async () => recentOrActive((await googleJoin(['campaign', 'ad_group_name', 'keyword_text', 'keyword_match_type'])).filter((r) => r.keyword_text)),
  g_device_daily: () => googleJoin(['campaign', 'device']),
  // Every conversion action by its exact Google Ads name
  g_actions_daily: async () => (await windsor('google_ads', ['date', 'campaign', 'conversion_action_name', CONV_METRIC]))
    .filter((r) => num(r[CONV_METRIC]))
    .map((r) => ({ date: r.date, campaign: r.campaign, action: String(r.conversion_action_name || '').replace(/^.*?\(web\)\s*/, ''), action_full: r.conversion_action_name, cat: googleCat(r.conversion_action_name), conversions: r3(num(r[CONV_METRIC])) })),
  g_gender_daily: async () => (await googleJoin(['campaign', 'gender_type'])).filter((r) => r.gender_type),

  // UAE emirates individually, other countries grouped. Meta does not report WhatsApp chats or calls by region.
  m_regions: async () => {
    const [metaR, goog] = await Promise.all([meta(['region']), googleJoin(['country', 'region'])]);
    const agg = new Map();
    const put = (base, r) => {
      const key = JSON.stringify(base);
      const o = agg.get(key) || { ...base, spend: 0, impressions: 0, clicks: 0, results: 0 };
      o.spend += num(r.spend); o.impressions += num(r.impressions); o.clicks += num(r.clicks); o.results += num(r.results);
      agg.set(key, o);
    };
    for (const r of metaR) { const reg = META_UAE[r.region]; put({ date: r.date, ch: 'M', country: reg ? 'United Arab Emirates' : 'Outside UAE', region: reg || 'All regions' }, r); }
    for (const r of goog) { const uae = r.country === 'United Arab Emirates'; put({ date: r.date, ch: 'G', country: r.country || 'Unknown', region: uae ? (GOOGLE_UAE_FIX[r.region] || r.region) : 'All regions' }, r); }
    return [...agg.values()].map((o) => ({ ...o, spend: r2(o.spend), results: r3(o.results) })).filter((o) => o.spend || o.impressions || o.results);
  },

  // Lead sheet, as counts only
  leads: leadRows,
};

export default async function handler(req, res) {
  const id = req.query && req.query.id;
  const build = BUILDERS[id];
  if (!build) { res.status(404).json({ error: 'Unknown dataset' }); return; }
  if (id !== 'leads' && !process.env.WINDSOR_API_KEY) { res.status(500).json({ error: 'WINDSOR_API_KEY is not set in the Vercel project' }); return; }
  try {
    const rows = await build();
    const cols = []; const seen = new Set();
    for (const r of rows) for (const k of Object.keys(r)) if (!seen.has(k)) { seen.add(k); cols.push(k); }
    res.setHeader('Cache-Control', id === 'leads' ? 'public, s-maxage=900, stale-while-revalidate=86400' : 'public, s-maxage=3600, stale-while-revalidate=86400');
    res.status(200).json({ updated: new Date().toISOString(), cols, rows: rows.map((r) => cols.map((c) => (r[c] === undefined ? null : r[c]))) });
  } catch (e) {
    res.setHeader('Cache-Control', 'no-store');
    res.status(502).json({ error: String((e && e.message) || e) });
  }
}

export { leadRows as _leadRows, googleCat as _googleCat, outcomeOf as _outcomeOf, sourceOf as _sourceOf, leadDate as _leadDate, marketOf as _marketOf };
