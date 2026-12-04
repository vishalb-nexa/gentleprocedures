# Gentle Procedures — Paid Media & Lead Quality Dashboard (live)

A public dashboard for Gentle Procedures Clinic, built on the same setup as the AURAK and Allianz dashboards.
Three tabs: **Overview**, **Meta Ads**, **Google Ads**. Visitors need no login. The page reads live data from
this site's own `/api/data` endpoint, which pulls from Windsor.ai and the clinic's lead sheet on the server.
Keys never reach the browser, and the lead sheet is returned **as counts only** (no names, phones or emails).

```
index.html        the dashboard page
fonts.css         Poppins / Chakra Petch (embedded)
api/data.js       serverless function: Windsor.ai + lead sheet -> dashboard data
vercel.json       gives the function up to 60 s per request
package.json      marks the project as Node 18+ (ES modules)
.env.example      the environment variables
```

## Deploy (about 5 minutes)

1. **GitHub:** create a new repository (e.g. `gentle-procedures-dashboard`) and upload every file and folder here (keep `api/` as a folder).
2. **Vercel:** Add New → Project → import that repository. Framework preset **Other**, build command and output directory empty.
3. **Environment variables** (Settings → Environment Variables), then **Redeploy**:
   - `WINDSOR_API_KEY` — the Windsor.ai API key.
   - Lead sheet access, one of:
     - **Recommended:** `GOOGLE_SERVICE_ACCOUNT_JSON` = a Google Cloud service-account JSON key (enable the Google Sheets API on its project), and share the sheet **GENTLE_PROCEDURES_WEBSITE_LEADS** as Viewer with the key's `client_email`. The sheet stays private.
     - **Quick:** set the sheet to *Anyone with the link can view* and leave `GOOGLE_SERVICE_ACCOUNT_JSON` unset.
4. Open the Vercel URL and share it with the client.

Accounts used (must stay connected in Windsor.ai): Meta **Gentle Procedures Clinic (1756359162461117)**, Google Ads **Gentle Procedures Clinic UAE NCC (683-144-8643)**.

## What each tab shows

- **Overview** — spend, clicks, impressions, CTR, reach, total results and cost per result; results split by type (WhatsApp, calls, form submissions, map clicks, email clicks); then **lead quality from the lead sheet**: leads logged, qualified, disqualified, in process, booked, qualified rate, cost per qualified lead; a **destination** table (WhatsApp / Phone call / Website form) putting Meta- and Google-reported results next to the clinic's qualified, disqualified and booked leads; leads by platform; lead outcomes; weekly leads by status; website-form leads by campaign tag; UAE vs international numbers; channel, placement and region tables.
- **Meta Ads** — results = **WhatsApp conversations started + calls placed**, each shown separately, by campaign, ad set, ad, placement, device, gender and region.
- **Google Ads** — every conversion action shown **separately**, counted as **All conversions** (primary + secondary, matching "All conv." in Google Ads): Book a Visit Form Submit, whatsapp_clicks, Phone Click, google map click, apple map click, waze click and Email Click — by campaign, ad group, ad, keyword, device, gender and region, plus a "Conversions by action" table with the exact action names.

## Definitions

- **Meta WhatsApp** = `messaging_conversation_started_7d`; **Meta calls** = `click_to_call_native_call_placed`.
- **Google conversions** use `all_conversions` (`CONV_METRIC` in `api/data.js`). Since 29 Oct 2026 only Book a Visit Form Submit is primary in the account; WhatsApp, phone and map clicks are secondary and would be missing from the primary "Conversions" metric. Actions are matched on name (`GOOGLE_CATS`): form/submit → Form, whatsapp → WhatsApp, phone/call → Phone, google map / apple map / waze → their own columns (summed as Maps on the Overview), email → Email. A new action with another name counts under "other" (still in totals and in the by-action table).
- **Lead sheet tabs:** Contact Form + Contact Form AR (website forms), Call Leads (calls), Convo AI Leads (WhatsApp). Status comes from `Status` (forms, WhatsApp) or `Qualified` (calls): Qualified / Unqualified (shown as *Disqualified*) / In process; blank = *Not reviewed*. The summary columns on the right of each tab are ignored. Rows whose first name is "Test" are skipped.
- **Booked** = the outcome at the start of Feedback ("Booked. …"), or the last part of Follow Up ("…, Call, Booked").
- **Platform of a form lead:** gclid / gbraid or utm_source paidsearch/pmax → Google Ads; paid Meta UTM → Meta Ads; ig/fb without paid tags → Organic social; no tags → Website (no tracking). WhatsApp and call rows have no source column, so they show as "source not captured".
- **Cost per qualified lead** = total ad spend ÷ all qualified leads in the sheet (includes non-ad leads).
- **Market** = UAE if the phone number starts 971 / 05x, otherwise International.
- Data starts 1 Oct 2026 (`START` in `api/data.js`). Dates are in UAE time.

## How "live" works

Ad data is cached at Vercel's edge for 1 hour, the lead sheet for 15 minutes (`Cache-Control` lines at the bottom of `api/data.js`). The first visit after a deploy can take 10–40 seconds.

## Troubleshooting

Open `/api/data?id=leads` or `/api/data?id=g_daily` in the browser to see the error message.
- `WINDSOR_API_KEY is not set` → add the variable and redeploy.
- `The lead sheet is not readable` → share the sheet with the service account (or set link sharing), then redeploy.
- `Google Sheets 403` → the service account's project needs the Google Sheets API enabled, or the sheet isn't shared with it.

## Security

Only the keys are secret, and they stay in Vercel. The dashboard is public to anyone with the link; to restrict it, enable Vercel Deployment Protection (password).
