# Sutton Coldfield Padel Box League

A members-only results website for the league. It's hosted free on GitHub Pages, and a Google Sheet is the database. You don't need any accounts beyond the Google account you already have.

- **Sign in:** only emails on the league's members list can sign in. Each person gets a one-time code by email, so there are no passwords.
- **Log a win:** the **winning captain** enters the score, with their team recorded as the home team: two sets, plus a championship tiebreak at one set all, entered as 1-0 to the team that won it.
- **Unfinished matches:** turn on **Unfinished match** and enter only the completed sets (no tiebreak). One set all: either team can log it. One set up: the team ahead logs it. The other team confirms it as usual. In the Sheet these rows have `yes` in the **Unfinished** column.
- **Confirm:** the **losing captain** is emailed and confirms the result, or disputes it with a reason. The player who logged it is emailed either way, and the league gets a **daily summary**.
- **Resolve disputes:** a **league admin** opens the **Disputes** page and confirms the result as logged, corrects the score, or voids it. The player who logged it and the player who disputed it are emailed the outcome.
- **Results:** confirmed results go straight into each league's table, a **results grid** (every team against every other, by Team ID, showing each team's points and score) and a list of matches.
- **Points:** 5 for a 2-0 win, 4 for a 2-1 win, 2 for a 1-2 loss, 1 for a 0-2 loss. Teams level on points are split by set difference, then game difference. The championship tiebreak counts as one set and one game. Unfinished: 2 points each at one set all; 2 to the team a set up and 1 to the other. An unfinished match counts as played (form `U`), not as a win or loss, and its completed sets and games count in the differences.

To try it without setting anything up, open the site while `js/config.js` is empty. It runs in **demo mode** with sample teams and results.

---

## How it fits together

```
 Browser ── GitHub Pages: index.html, css/, js/   (no secrets in here)
    │
    │  JSON requests to the script's web app URL
    ▼
 Google Apps Script (apps-script/Code.gs), running as the league's Google account
    ├── checks every request: who is signed in, and are they allowed to do this?
    ├── Google Sheet ... Settings, Teams, Members, Results, Email log
    └── Gmail ........... sign-in codes, "please confirm" and "result confirmed" emails
```

The website only ever talks to the script. The script is the only thing that reads or writes the Sheet, and the Sheet stays private to you.

### Security

| Threat | What stops it |
|---|---|
| Someone not on the list tries to sign in | The script only emails a code to addresses on the **Members** tab. Anyone else gets an error and no email. |
| Guessing someone's code | Codes are 6 digits, expire after 10 minutes, and are thrown away after 5 wrong tries. Each address can get at most one code a minute and 5 an hour. |
| Faking a sign-in | A signed-in browser holds a token signed with a secret that only the script knows (stored in Script Properties, not in the Sheet). A token that has been changed, or is over 30 days old, is refused. |
| Removing someone | Every request re-checks the Members tab, so deleting a row locks that person out straight away. To sign *everyone* out, run `signEveryoneOut` in the script editor. |
| A captain edits the page to fake a result | The browser can't touch the Sheet. The script validates the score, works out the winner itself, and only lets the winning captain submit and the losing captain confirm. |
| Formula injection into the Sheet | Everything the script writes is stored as plain text, so a "dispute reason" like `=IMPORTXML(...)` can never run as a formula. |
| Reading other people's email addresses | The website never receives anyone's email address except your own. |
| Script injection (XSS) | The page builds everything with `textContent` (never `innerHTML`). A strict Content Security Policy means only the site's own scripts can run, and it can only contact Google's script servers. |
| Email abuse | Each team can log at most 10 results per 24 hours, and the same fixture can't be logged twice on the same date. Sign-in codes stop before they use up the emails results need. Team names and reasons are HTML-escaped in every email. |

All of this is checked by automated tests (`tests/`), which run on every push.

---

## Setting it up (about 15 minutes, once)

Do this signed in to the Google account that the emails should come from, ideally a league account rather than your personal one.

### 1. Make the spreadsheet

1. Go to [sheets.new](https://sheets.new) to make a **new, empty** Google Sheet, and name it (e.g. "League results"). Don't reuse the sheet from the first version.
2. Click **Extensions → Apps Script**. Delete what's in `Code.gs`, paste in the whole of [`apps-script/Code.gs`](apps-script/Code.gs), and click **Save** (the disk icon).
3. In the toolbar, choose **`setup`** from the function dropdown and click **Run**.
4. Google asks for permission. Click **Review permissions** and choose your account. You'll see "Google hasn't verified this app": click the small **Advanced** link at the bottom left (you may need to scroll down), then **Go to … (unsafe)**, then **Allow**. "Unsafe" just means Google hasn't reviewed a script you wrote yourself.
5. Back in the Sheet, you'll now have tabs called **Settings**, **Teams**, **Members**, **Results** and **Email log**.

### 2. Fill in your league

- **Settings:**
  - League name.
  - Current season (e.g. `2026`).
  - Site link: `https://samelgar141-netizen.github.io/Tennis-Results-Webpage/`
  - League emails: who gets the daily summary of confirmed, disputed and resolved results (comma separated). To switch the summary on, run **`installDailySummary`** once from the script editor (it sends at about 8pm, and only on days something happened). `removeDailySummary` switches it off.
  - Optionally, a reply-to address.
- **Teams:** one row per team.
  - **Team ID:** a short, lowercase code with no spaces, like `sutton`. Don't change it once the team has results.
  - **Team name:** e.g. `Sutton Tennis Club`.
  - **Division:** e.g. `Division 1`. Teams only play others in the same division. The website shows it as **League 1** (any "Division" in the name is shown as "League"), so you can also just type `League 1`. Keep each team's value the same once results are logged, because results are matched to teams by it.
  - **Active:** ticked. Untick it to hide a team from the opponent list.
- **Members:** everyone who may sign in.
  - **Email**, and **Name**.
  - **Role:** `captain` logs and confirms results; `viewer` only sees results; `admin` can also resolve disputes on the site's **Disputes** page (give an admin a Team ID if they also captain a team; they can't resolve disputes involving their own team).
  - **Team ID:** required for captains.

Optional: in the script editor, run **`sendTestEmail`** to check that email works. It sends a test email to you.

### 3. Put the script online

1. In the script editor, click **Deploy → New deployment**. Click the cog next to "Select type" and choose **Web app**.
2. Set **Execute as: Me** and **Who has access: Anyone**. It must be "Anyone", not "Anyone with a Google account". Members don't need Google accounts, and the script does its own sign-in checks.
3. Click **Deploy** and copy the **Web app URL**. It ends in `/exec`.
4. Paste it into [`js/config.js`](js/config.js) as `appsScriptUrl`, or send it to me and I'll do it. It's safe to publish. Once that change is on the `main` branch, the site is live.

### 4. Test it

The quickest way is with test data. In the script editor, run **`loadTestData`**. It adds:

- test settings (league name "Test Tennis League");
- four test teams over two divisions, all with IDs starting `test-`;
- a captain for each team, plus a viewer, using `+test-` versions of your own email address (e.g. `you+test-north@gmail.com`). Gmail delivers these to your normal inbox;
- two confirmed results, so the table isn't empty.

When you've finished testing, run **`clearTestData`**. It deletes the test teams, members and results, and their entries in the Email log. It puts your Settings back the way they were, and signs everyone out. Anything that isn't test data is left alone, so it's safe to run even after you've added real teams.

To test by hand instead, add yourself as captain of two teams. Gmail ignores anything after a `+`, so `you+teama@gmail.com` and `you+teamb@gmail.com` both arrive in your inbox. Either way:

1. Sign in as team A and log a win against team B.
2. Check that team B's inbox gets a "Please confirm" email.
3. Sign in as team B, go to **Confirmations**, and click **Confirm result**.
4. Check that the league address gets "Result confirmed", and that the table updates.

### If you change the script later

Paste in the new `Code.gs` and save. Then go to **Deploy → Manage deployments**, click the pencil, set **Version: New version**, and click **Deploy**. The web app URL stays the same, so the website doesn't need changing.

---

## Running the league

Everything is done in the Google Sheet (no code needed), apart from disputes, which admins can also resolve on the site.

- **People:** add or delete rows on **Members**. Changes take effect on the member's next click.
- **Teams:** edit **Teams**. Renaming is fine; changing a Team ID isn't, once it has results.
- **Disputes:** the easiest way is the site's **Disputes** page, signed in as an `admin`: confirm as logged, correct the score, or void, with an optional note. When a result is disputed, every admin who isn't on either team is emailed a link to the Disputes page. The player who logged it and the player who disputed it get the outcome (and it's in the daily summary), and the result row records who resolved it, when, and the note. You can also do it by hand on **Results**, but then nobody is emailed:
  - correct the **Score** (home team first, e.g. `6-4, 3-6, 1-0`, with the tiebreak as 1-0 or 0-1) and set **Status** to `confirmed`; the winner follows the score; or
  - set **Status** to `void` so the winning captain can log it again.
- **New season:** change **Current season** on **Settings**. Old seasons stay viewable from the season picker on the site.
- **Did an email go out?** See the **Email log** tab. A result is always saved, even if an email fails.
- **Who did what:** every result row records who submitted, who responded and who resolved any dispute, and when.

Keep the Sheet private: it holds members' email addresses. Anyone you share it with as an editor can change results, so only share it with league organisers.

### Limits

- **Emails:** a normal Gmail account can send to about **100 recipients a day** (Google Workspace accounts: 1,500). A result uses 1–2 to ask for confirmation and 2–4 when it's confirmed. A sign-in uses 1, but people stay signed in for 30 days. That's plenty for a club league. If the quota does run out, results are still saved and the Email log says what wasn't sent.
- **Speed:** each action takes a second or two, because Apps Script starts up for every request.
- **Size:** comfortable for thousands of results. If the league ever outgrows it, only `js/api/appsscript.js` needs replacing (see below).

---

## For developers

No build step: plain HTML, CSS and JavaScript modules.

```
index.html              page shell and Content Security Policy
css/styles.css          all styling (light and dark)
js/app.js               screens: sign in, results, log a win, confirmations
js/api/appsscript.js    real backend        js/api/demo.js   demo backend (same interface)
js/scoring.js           score rules (mirrors scoreWinner in Code.gs)
js/standings.js         league table
apps-script/Code.gs     the server: sign-in, rules, Sheet access, emails
tests/                  server, browser and integration tests (see tests/README.md)
```

To swap backends later (for example to a hosted database), write another `js/api/*.js` with the same functions.

### Emails and Gmail's daily limit

A free Gmail account can email about 100 recipients a day from Apps Script. To stay well inside it, the site sends:

- **Result logged:** both players on the losing team (either can confirm).
- **Confirmed or disputed:** only the player who logged it.
- **Disputed:** every league admin who isn't on either team.
- **Dispute resolved:** the player who logged it and the player who disputed it.
- **League emails:** one daily summary instead of an email per result.

That's about three emails per result, plus sign-in codes (a sign-in lasts 30 days). Run `checkEmailQuota` in the script editor to see how many are left today. If you regularly run short, a Google Workspace account raises the limit to 1,500 a day.
