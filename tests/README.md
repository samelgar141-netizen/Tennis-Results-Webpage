# Tests

These run automatically on every push (`.github/workflows/tests.yml`). To run them locally:

```sh
cd tests && npm ci && npx playwright install chromium
```

| Suite | What it checks | Needs |
|---|---|---|
| `npm run test:server` | `apps-script/Code.gs`: sign-in codes (expiry, attempts, rate limits), tokens (tampering, expiry, removal from Members), winner-only logging and loser-only confirmation, score rules (and that they match `js/scoring.js` exactly), emails (recipients, escaping, quota), and that nothing typed on the site becomes a formula in the Sheet | Node only |
| `npm run test:e2e` | The website in demo mode: sign-in, results, logging, confirming, permissions, mobile layout | `python3 -m http.server 8123` running in the repo root |
| `npm run test:integration` | The website in a real browser using its **Apps Script** backend. Google's two web app hosts point at a local HTTPS stand-in that runs the real `Code.gs`, including Google's redirect, so CORS and the Content Security Policy are exercised for real | `openssl` |

`server/gas-fake.mjs` runs `Code.gs` in Node with in-memory versions of the Google services it uses (SpreadsheetApp, MailApp, CacheService, PropertiesService, LockService, Utilities). The fake Sheet behaves like the real one where it matters: it turns `=…` into a formula and `6-4` into a date unless the value is written as text.

Set `PLAYWRIGHT` to Playwright's `index.mjs` path if it isn't installed in `tests/node_modules`.
