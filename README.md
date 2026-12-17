# Tennis League Results

A members-only website for a tennis league, hosted free on GitHub Pages.

- **Sign in:** only emails on the league's members list can sign in. They get a one-time code by email, so there are no passwords.
- **Log a win:** the **winning captain** enters the score: two sets, plus a championship tiebreak at one set all.
- **Confirm:** the **losing captain** is emailed and confirms the result, or disputes it with a reason. The league address is emailed either way.
- **Results:** confirmed results go straight into the league table for each division, alongside a list of matches.

Try it without setting anything up: open the site while `js/config.js` is empty and it runs in **demo mode** with sample teams and results.

---

## How it fits together

```
 Browser ── GitHub Pages: index.html, css/, js/  (no secrets in here)
    │
    │  sign-in code, then reads/writes through Supabase's API
    ▼
 Supabase (free tier)
    ├── Auth ........ one-time email codes; refuses emails that aren't members
    ├── Postgres .... teams, members, results, with Row Level Security
    │                 all writes go through checked functions (supabase/schema.sql)
    └── pg_net ...... sends emails through Brevo's API; the key is kept in Supabase Vault
 Brevo (free tier) .. delivers the emails (300/day free)
```

### Why this backend

I looked at the options you suggested:

- **Google Sheets / Apps Script** (the first version) was fine for a quick start. But it has no real accounts or permissions, so every check was hand-written code. Gmail also limits it to about 100 emails a day, and it gets slow as the sheet grows.
- **DuckDB, or CSV files in GitHub** don't work for a public website with logins. The browser can't write to them safely without being handed a secret key, and anything in a public repository is public.
- **Supabase** gives you a proper Postgres database, a built-in login system, and security rules enforced **inside the database itself**. The website can't get around them, even if someone edits the page in their browser. It scales from one league to many without changing anything, and the free tier covers a league comfortably.

### Security

| Threat | What stops it |
|---|---|
| Someone not on the list tries to sign in | The sign-up hook refuses to create their account, so no code is ever emailed. Even if they got an account, every table is behind Row Level Security and they would see nothing. |
| A captain edits the page to fake a result | The browser has **no** write access to any table. Results can only be saved through `submit_result` / `respond_to_result`. These check who is calling (from Supabase's signed login token), validate the score, work out the winner, and only let the winner submit and the loser confirm. |
| Reading other people's email addresses | Members can see their own row only. The `submitted_by` column and the league settings can't be read from the website. |
| Stolen API keys | The site only holds Supabase's **public** key, which is designed to be public. The Brevo key lives encrypted in Supabase Vault, and the database's admin key is never in the site. |
| Script injection (XSS) | The page builds everything with `textContent` (never `innerHTML`). A strict Content Security Policy means only the site's own scripts can run and only Supabase can be contacted. The Supabase library is bundled with a pinned version in `vendor/` rather than loaded from a CDN. |
| Email spam or abuse | Supabase rate-limits sign-in codes. Each team can log at most 10 results per 24 hours, and the same fixture can't be logged twice. |
| Email content injection | Team names and dispute reasons are HTML-escaped in every email. |

All of this is checked by automated tests (`tests/`), which run on every push.

---

## Setting it up (about 40 minutes, once)

You'll need two free accounts: **Brevo** (sends the emails) and **Supabase** (database and logins).

### 1. Brevo: email sending

1. Sign up at brevo.com (free plan).
2. Go to **Senders, Domains & Dedicated IPs → Senders → Add a sender**. Use the address the emails should come from (e.g. the league's Gmail), then click the verification link Brevo emails you.
3. Go to **SMTP & API**:
   - **API Keys → Generate a new API key**. Copy it; it starts `xkeysib-`. You'll need it in step 2.4.
   - On the **SMTP** tab, note the **SMTP server**, **port**, **login**, and generate an **SMTP key**. You'll need these in step 2.6.

### 2. Supabase: database and logins

1. Sign up at supabase.com, then click **New project**. Choose a region near you (e.g. London) and save the database password somewhere safe.
2. **Create the database.** Open **SQL Editor → New query**, paste in the whole of [`supabase/schema.sql`](supabase/schema.sql), and click **Run**.
3. **Add your league.** Open [`supabase/example-data.sql`](supabase/example-data.sql), change the league name, website address, league email, sender email, teams and members to your real ones, then paste it into a new query and click **Run**. Later you can edit teams and members in **Table Editor** like a spreadsheet.
4. **Store the Brevo key securely.** In a new query, run this (with your key):
   ```sql
   select vault.create_secret('xkeysib-PASTE-YOUR-KEY', 'brevo_api_key');
   ```
5. **Authentication → URL Configuration.** Set **Site URL** to `https://samelgar141-netizen.github.io/Tennis-Results-Webpage/` and add the same address under **Redirect URLs**.
6. **Authentication → Emails → SMTP Settings → Enable custom SMTP.** Enter the Brevo SMTP details from step 1.3, with the sender email you verified. Supabase's built-in email only works for testing, so this step is required.
7. **Authentication → Emails → Templates.** Edit both **Magic Link** and **Confirm signup** so that they include the code. For example:
   - Subject: `Your sign-in code`
   - Body: `<p>Your sign-in code for the league site is:</p><h2>{{ .Token }}</h2><p>If you didn't ask for this, you can ignore this email.</p>`
8. **Authentication → Hooks** (recommended). Add a **Before User Created** hook, choose **Postgres**, schema `public`, function `hook_before_user_created`. This stops sign-in codes being sent to anyone not on your list. If your dashboard doesn't offer this hook, skip it: the database still blocks non-members, they'd just receive a code that gets them nowhere.
9. Leave **Authentication → Sign In / Providers → Email** enabled, with **Allow new users to sign up** switched on. A member's account is created the first time they sign in, and the hook makes sure only members can do that.
10. **Project Settings → API Keys.** Copy the **Project URL** and the **publishable** key (or the legacy **anon** key). **Do not** copy the `service_role` / secret key.

### 3. The website

1. Put the two values from step 2.10 into [`js/config.js`](js/config.js) (or send them to me and I'll do it). Both are safe to publish.
2. GitHub Pages already serves the `main` branch, so once this is merged the site is live at the Site URL above.

### 4. Test it

Add yourself as captain of two teams' worth of addresses. Gmail ignores anything after a `+`, so `you+teama@gmail.com` and `you+teamb@gmail.com` both arrive in your inbox. Then:

1. Sign in as team A and log a win against team B.
2. Check that team B's inbox gets a "Please confirm" email.
3. Sign in as team B, go to **Confirmations**, and click **Confirm result**.
4. Check that the league address gets "Result confirmed" and the table updates.

---

## Running the league

All of this is done in the Supabase dashboard; no code needed.

- **Add or remove people:** edit the **Table Editor → members** table. Removing a row locks that person out straight away. Roles:
  - `captain` (needs a `team_id`): logs wins and confirms results for that team;
  - `viewer`: sees results only;
  - `admin`: can also see the members list. Give an admin a `team_id` too if they also captain.
- **Teams:** edit **teams**. Don't change a team's `id` once it has results; renaming is fine. Set `active` to false to hide a team from the opponent list.
- **Disputes:** in **results**, either:
  - fix the `sets` / `winner_team_id` and set `status` to `confirmed`; or
  - set `status` to `void` so the winning captain can log it again.
- **New season:** in **league_settings**, change `current_season` (e.g. `2028`). Old seasons stay viewable from the season picker.
- **Did an email go out?** Run `select * from email_log order by id desc limit 20;` in the SQL Editor. For Brevo's reply, run `select * from net._http_response order by created desc limit 20;`. A result is always saved even if an email fails.

### Costs and limits

- **Supabase free tier:** 500 MB of database (a league uses well under 1 MB a season) and 50,000 monthly users. Free projects **pause after a week with no activity**. Out of season, open the dashboard and click **Restore**; nothing is lost. The Pro plan ($25/month) never pauses.
- **Brevo free tier:** 300 emails a day.

---

## For developers

No build step: plain HTML, CSS and JavaScript modules.

```
index.html            page shell and Content Security Policy
css/styles.css        all styling (light and dark)
js/app.js             screens: sign in, results, log a win, confirmations
js/api/supabase.js    real backend      js/api/demo.js   demo backend (same interface)
js/scoring.js         score rules (mirrors score_winner in schema.sql)
js/standings.js       league table
supabase/schema.sql   tables, security rules, functions, emails
tests/                database, browser and integration tests (see tests/README.md)
```

To swap backends later, write another `js/api/*.js` with the same functions.
