# SEC Insider Trading Scraper

Standalone Node script that pulls **SEC EDGAR Form 4** (insider transactions) and **Form 144** (notice of intent to sell restricted stock). Both surface direct insider-liquidity events at US public companies — officers, directors, and 10%+ owners.

| Form | What it is | When it's filed |
|---|---|---|
| **Form 4** | Statement of Changes in Beneficial Ownership | Within 2 business days of an insider's stock transaction |
| **Form 144** | Notice of Proposed Sale of Securities | Before an insider sells restricted stock; covers next 90 days |

Single file. Zero dependencies beyond Node 20+. Public EDGAR API, no auth.

For tender-offer / M&A signals, see the companion repo: [`sec-tender-offer-scraper`](https://github.com/harsh719/sec-tender-offer-scraper).

## Quick start

```bash
git clone https://github.com/harsh719/sec-insider-trading-scraper.git
cd sec-insider-trading-scraper

# Last 7 days of Form 4 (default)
node scrape.js

# Last 30 days of Form 144
node scrape.js --form=144 --days=30

# With verified emails (free MailsFinder key at mailsfinder.com)
MAILSFINDER_API_KEY=your_key node scrape.js --form=4 --days=7
```

## Output

CSV + JSON, columns:

| Column | Notes |
|---|---|
| `form` | `4` or `144` |
| `accession` | EDGAR accession number — unique per filing |
| `filed_at` | Filing timestamp (ISO date) |
| `issuer_name` | Company that issued the stock |
| `issuer_ticker` | Stock ticker (when listed on a major exchange) |
| `issuer_cik` | EDGAR CIK identifier |
| `issuer_domain` | Resolved via SearXNG (only when enrichment is enabled) |
| `insider_name` | Officer / director / 10%+ owner |
| `insider_cik` | EDGAR CIK if registered |
| `first_name`, `last_name` | Best-effort split. EDGAR uses `LAST FIRST` sometimes. |
| `email`, `email_status` | MailsFinder result. `verified` / `not_found` / `error` / `not_enriched` / `no_domain` |
| `primary_doc_url` | EDGAR browse URL for that filer's recent filings |

## CLI flags

| Flag | Default | Purpose |
|---|---|---|
| `--form=4 \| 144` | `4` | Which form to pull. |
| `--days=7` | `7` | Trailing window. |
| `--max=200` | `200` | Hard cap on filings per run. |
| `--config=path` | none | Path to JSON config. |

Form 4 has very high daily volume (1,000+ filings/day across all US public companies). Form 144 is a few hundred per day.

## How email enrichment works

For each filing's insider:

1. Resolve issuer's website by querying SearXNG with `"{ticker}" "{name}" investor relations`. Strips well-known financial-news/SEC/aggregator hostnames.
2. Try MailsFinder with `(first_name, last_name, issuer_domain)` — and re-try with the name reversed (EDGAR formats names as `LAST FIRST` in some cases).
3. Output `email` only when MailsFinder returns a verified address.

Issuer-domain resolution is one SearXNG query per **unique issuer** (deduped — Apple has dozens of Form 4s/week, only one resolution call). MailsFinder is one call per filing.

At default concurrency (6), a 200-filing run takes 1–3 minutes.

## What this is good for

- Cold outreach to executives near personal liquidity events (HNW prospects)
- Alerting on insider sentiment (clusters of buying or selling)
- Backfilling enrichment data for an existing executive list

## What this is NOT

- Not a substitute for an institutional EDGAR feed (Capital IQ, FactSet, Bloomberg) — those have richer normalized data + transaction-level details.
- Not a financial-advice tool. Insider trading has many drivers; treat each filing as a signal, not a thesis.

## Caveats

- **EDGAR rate limit** — 10 requests/second. Script paces itself but if you bump concurrency, expect 429s.
- **`User-Agent` requirement** — SEC blocks 403 without `Name email@host`. Default works; set `EDGAR_USER_AGENT` env var to override.
- **Insider names on Form 4** are usually `LAST FIRST [MIDDLE]`. The split helper tries both orderings; ambiguous compound surnames may verify under the wrong name. Always sanity-check before bulk outreach.
- **Issuer domain resolution is best-effort** — for well-known public companies it works ~90%+ of the time. For obscure micro-caps it can return false positives; the email lookup will then return `not_found` rather than emailing the wrong domain. Safer failure mode.
- **Form 144 went 100% electronic in April 2023.** Pre-2023 paper filings aren't in this stream.

## Companion repos

- [`sec-tender-offer-scraper`](https://github.com/harsh719/sec-tender-offer-scraper) — SC TO-T tender-offer signals (M&A targets).
- [`sec-insider-signals-scraper`](https://github.com/harsh719/sec-insider-signals-scraper) — combined repo (Form 4 + 144 + SC TO-T).
- [`b2b-intent-signals-scraper`](https://github.com/harsh719/b2b-intent-signals-scraper) — full Apify orchestrator across 7 sources for B2B intent signals.
- [`yc-startup-leads-scraper`](https://github.com/harsh719/yc-startup-leads-scraper) — YC hiring-startup leads.

## License

MIT.
