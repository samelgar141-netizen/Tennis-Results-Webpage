# Tests

These run automatically on every push (`.github/workflows/tests.yml`). To run them locally:

```sh
cd tests && npm ci && npx playwright install chromium
```

| Suite | What it checks | Needs |
|---|---|---|
| `npm run test:db` | `supabase/schema.sql` on a real Postgres: who can read and write what, the score rules, winner-only logging and loser-only confirmation, emails (recipients and escaping), rate limit, sign-up hook | Postgres 16 (`PGHOST`, `PGPORT`, user `postgres`) |
| `npm run test:e2e` | The website in demo mode: sign-in, results, logging, confirming, permissions, mobile layout | `python3 -m http.server 8123` running in the repo root |
| `npm run test:integration` | The website using its **Supabase** backend against the real schema behind a real PostgREST. Only Supabase Auth is faked (`integration/fake_supabase.py`) | Postgres plus the `postgrest` binary (`POSTGREST_BIN`) |

`db/supabase-stub.sql` adds the few Supabase pieces plain Postgres lacks (`auth.jwt()`, roles, `pg_net`, Vault), so emails are recorded in `net.sent` rather than sent.
