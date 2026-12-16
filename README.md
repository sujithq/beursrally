# Keystone Portfolio

A polished, dependency-free stock portfolio tracker that runs entirely in the browser. There is no
application backend, account, telemetry, package install, or secret API key. The hosted app reads a
public scheduled quote snapshot; all portfolio data remains local.

## GitHub Pages

The app is published from [`sujithq/beursrally`](https://github.com/sujithq/beursrally) at
**[sujithq.github.io/beursrally](https://sujithq.github.io/beursrally/)**. Every push to `main` runs
the calculation tests and deploys the repository root through
[`.github/workflows/pages.yml`](.github/workflows/pages.yml).
The account's verified custom-domain alias is also live at
[beursrally.quintelier.dev](https://beursrally.quintelier.dev/).
The [`Publish market data`](.github/workflows/market-data.yml) workflow serializes quote and
history updates, then deploys the exact commit that contains the refreshed file.

## Open the app

- **Hosted:** open [sujithq.github.io/beursrally](https://sujithq.github.io/beursrally/).
- **Directly:** open [`index.html`](index.html) in a modern browser.
- **Verified preview:** `http://127.0.0.1:4173/` is running from this session while the preview process remains active.
- **Automated calculation tests:** run `node tests.js` from this folder.

The direct-file path was verified in an isolated Microsoft Edge profile. IndexedDB became ready and
all local scripts loaded under `file:`.

## What is included

- Create, edit, and delete buy/sell transactions with instrument name, ticker, ISIN, execution
  timestamp, status, quantity, EUR unit cost, EUR fees, market currency, and computed cash total.
- EUR is the portfolio settlement currency for unit cost and fees. USD, GBP, CHF, CAD, AUD, JPY,
  DKK, SEK, NOK, PLN, and HKD remain available as the instrument's market/quote currency.
- A normalized fingerprint blocks exact duplicates across instrument identifier, timestamp, side,
  quantity, unit price, fees, and currency. The matching stored record is displayed.
- Likely near-duplicates require a deliberate override. The same protection is available during JSON
  import.
- Holdings show quantity owned, weighted average buy price excluding fees, all-in break-even, invested
  capital, current quote, current value, unrealized amount, and unrealized percent.
- Every holding has an SVG performance chart comparing invested capital with market value at the
  latest effective quote.
- Historical holding charts use daily EUR close or fund NAV data from **9 Nov 2026**, reconstruct quantity and
  invested capital from each transaction, and append one point per trading day.
- Published prices load automatically from `quotes.json`; users can refresh them in the app and can
  still save or restore manual quotes per holding.
- Search and filter transactions by text, side, status, and currency.
- JSON backup export/import, field-level validation, oversell validation, accessible native dialogs,
  responsive desktop/mobile layouts, and a genuine empty state.
- “Load example” is click-only. It never preloads during startup. Example records and their quote are
  marked and removable through **Remove example data**.

## Local persistence and backups

The app first uses IndexedDB (`folio-local-portfolio`). If IndexedDB is unavailable or does not
respond, it falls back to localStorage and shows a persistent warning. A failed save does not commit
the visible portfolio change. All data remains scoped to that browser/profile and origin.

Browser cleanup, a private profile, or switching browsers/origins can remove or hide local data.
Use **Export** regularly and keep the JSON file private. The app has no recovery service.

## Scheduled quote feed

- Instrument identity, latest quotes, and daily history are runtime-managed in IndexedDB. The existing
  static [`quotes.json`](quotes.json), [`market-history.json`](market-history.json), and
  [`quote-sources.json`](quote-sources.json) are bootstrap/fallback snapshots for the original
  portfolio; they are not required for a newly entered instrument.
- [`scripts/update-quotes.mjs`](scripts/update-quotes.mjs) fetches best-effort latest regular-market
  prices from the keyless Yahoo Finance chart endpoint and official open-ended-fund NAVs from the
  configured provider, converts source currencies to EUR, and writes
  [`quotes.json`](quotes.json). A fund configuration cannot fall back to a Yahoo exchange listing.
  GBP pence/FX normalization is tested explicitly.
- Known ISIN/ticker resolution normalizes The Coca-Cola Company (`US1912161007` / `KO`) to a USD
  market quote while preserving the broker's EUR-settled unit cost and EUR fees. Scheduled quotes
  and daily history therefore convert the market price to reporting EUR without repricing basis.
- The feed is refreshed by [`.github/workflows/market-data.yml`](.github/workflows/market-data.yml)
  every **5 minutes from 07:00–17:55 UTC on weekdays** and through an explicit manual `quotes`,
  `history`, or `both` dispatch. Scheduled invocations no longer re-check runner wall-clock time, so
  delayed jobs still perform the mode selected when they were scheduled. The publisher writes and
  deploys only when a quote value, stale state, or error set changes. Repeated
  checks do not rewrite `checkedAt`, `fetchedAt`, or `asOf`; those file dates move only with a
  materially changed snapshot.
- While the app is open, it checks `quotes.json` every **5 minutes** by default. The interval can be
  changed to 5, 10, 30, or 60 minutes and is stored with the local preferences.
- The app also checks [`app-version.json`](app-version.json). Long-open tabs show a non-destructive
  update banner instead of continuing to run an older UI workflow after a Pages deployment.
- **Check latest prices** refreshes the published snapshot and any configured runtime endpoint.
  Browsers cannot securely
  dispatch a GitHub workflow or fetch Yahoo directly because that would expose credentials or violate
  CORS; the five-minute server job supplies the fresh data without a proxy or API key.
- The browser keeps the latest and previous distinct published prices in IndexedDB. Holdings show a
  green `↑`, red `↓`, or orange `→` with the percentage change from the prior published snapshot.
- The app displays **refresh attempted** separately from **data updated**. Published market values
  become stale after 72 hours; daily fund NAVs allow five calendar days for delayed publication.
  The last-known-good value remains available for valuation with a visible warning.
- Automatic quote timestamps and stale states are shown in the dashboard. A refresh failure keeps the
  previous quote only when one exists and labels it stale.
- A locally saved manual quote always takes precedence. The holding dialog and row can return that
  instrument to a runtime or scheduled quote without touching transaction history.
- When a scheduled quote is available behind a manual override, the holding row and detail panel show
  the scheduled value and expose an explicit action to restore it.
- The direct `file:` build cannot reliably fetch `quotes.json`; it remains fully usable with manual
  quotes.

Providers: [Yahoo Finance](https://finance.yahoo.com/) for exchange-listed securities and the BNY
fund's [official FE Precision NAV page and history feed](https://www.bny.com/investments/nl/en/intermediary/fund/bny-mellon-brazil-equity-fund-euro-a-IE00B23S7K36/)
for its open-ended fund. This is a best-effort data convenience, not a real-time, guaranteed, or
independently verified market-data service. Adding an instrument does not require a source-file or
workflow change: confirm a resolver candidate or enter its local manual mapping and optional quote.
See [Runtime market provider](docs/RUNTIME_MARKET_PROVIDER.md) for the browser CORS boundary,
optional endpoint contract, and privacy guarantees.

## Daily market history

- [`scripts/update-market-history.mjs`](scripts/update-market-history.mjs) performs the 9 Nov 2026
  backfill once, then merges only new/revised daily closes.
- The BNY Mellon Brazil Equity EUR A history uses the fund's BNY-hosted
  [FE Precision fund page](https://www.bny.com/investments/nl/en/intermediary/fund/bny-mellon-brazil-equity-fund-euro-a-IE00B23S7K36/)
  and the public
  [`GetPriceHistory` feed](https://digital.feprecisionplus.com/bnymchintermediary/de-de/bnym/DownloadTool/GetPriceHistory).
  Other listed instruments continue to use Yahoo's chart history.
- [`.github/workflows/market-data.yml`](.github/workflows/market-data.yml) runs the history mode at
  22:30 UTC on weekdays and publishes it through the same serialized path as quotes. A non-fast-forward
  push is never force-retried: generation restarts from fresh `main`, preserving the other data file.
- USD historical prices are converted with the matching historical EUR/USD value; EUR listings stay
  in EUR. The chart filters the published series to the holding's first purchase date.
- Runtime endpoint history is cached locally. A failed refresh retains last-known-good points and marks
  them stale; the manual quote/transaction timeline remains available when no history exists.
- Symbols without usable daily history keep the existing current-quote/transaction fallback. A
  provider change triggers a full backfill from the configured portfolio history start instead of
  blending incompatible price series.
- Executed records dated after the current time are retained as entered, surfaced as data-quality
  warnings, and excluded from historical chart reconstruction until their execution time. New
  manual entries are blocked for correction; imports preserve the original record and expose an Edit
  action. Pending future-dated records remain explicitly pending.

## Runtime instrument catalog

- Unknown instruments resolve first from the versioned local catalog, then from a configured optional
  endpoint. Multiple ticker matches require an explicit exchange/security choice.
- The transaction form stores a confirmed or manual mapping locally with company, ISIN, ticker,
  exchange/market, quote currency, security type, valuation type, resolver source, confidence,
  ambiguity state, and timestamps. Funds use `fund`/`nav`; their ticker and exchange listing are not
  used as a pricing identity.
- No transaction quantity, price, fee, or amount is sent to a resolver. Endpoint URLs cannot contain
  credentials or secret-bearing query parameters.
- If automatic resolution fails, save the transaction with a manual mapping/quote or export a
  sanitized unresolved request. The repository-local
  [instrument-resolution skill](.github/skills/instrument-resolution/SKILL.md) can turn that
  sanitized request into a reviewed catalog suggestion.
- Backups include optional instrument-catalog and market-cache records. Old backups remain valid.

## Calculation model

- Only `executed` transactions affect open holdings.
- A transaction's `currency` identifies the instrument's market/quote currency. `unitPrice`,
  `fees`, `settlementCurrency`, and `feesCurrency` are EUR settlement values; both currency fields
  default to EUR during legacy import, so the supplied USD-market/EUR-settlement exports retain their
  original invested capital.
- Holdings are grouped by ISIN, or by ticker plus exchange when no ISIN exists, and settlement
  currency. Published/runtime market prices are EUR-normalized before use, so market and broker
  settlement currencies are not mixed.
- Average buy price is gross purchase basis divided by remaining shares, excluding fees.
- All-in break-even includes remaining proportional purchase fees.
- A sell proportionally reduces remaining gross and fee basis. Its own sell fee reduces net proceeds
  but is not added to the remaining holding basis; realized P/L is not tracked.
- Pending/cancelled entries remain visible but do not affect holdings.
- Published and manual quotes are snapshots and do not alter historical transactions.

The screenshot example is represented with consistent EUR settlement values. It contains three
Akamai entries and a removable manual quote; the first two same-day transactions are deliberately
part of the trusted example set while normal user-entry duplicate checks remain active.

## Verification performed

- `node --check logic.js`
- `node --check storage.js`
- `node --check app.js`
- `node tests.js` — **23 focused tests passed**
  - normalized exact fingerprints and edit exclusion
  - exact and near-duplicate boundaries
  - same-ISIN/company conflict detection
  - EUR settlement with independent market currency
  - buy/sell totals
  - weighted average and all-in break-even
  - partial-sell basis
  - pending/cancelled exclusion
  - currency separation
  - oversell rejection
  - daily shares, invested capital, and market value reconstruction
  - Coca-Cola ISIN/ticker resolution without repricing EUR basis
  - future-dated executed validation and as-of chart exclusion
  - duplicate re-import stability after metadata normalization
  - quote-driven timeline values
- `node --test tests/quotes.test.mjs` — **13 focused quote tests passed**
  - GBX/GBP normalization
  - latest finite close fallback
  - USD and GBP to EUR conversion
  - Coca-Cola `KO` USD quote conversion to EUR
  - official BNY FE Precision NAV extraction
  - exact FE Precision request URL and BNY fund identity
  - missing-FX failure behavior
- `node --test tests/dialog-layout.test.mjs` — responsive flex/scroll contract for the holding
  detail dialog at desktop and mobile viewport heights
- `node --test tests/runtime-market.test.mjs` — runtime catalog, ambiguity, NAV identity, cache
  fallback, manual quote precedence, endpoint privacy, URL validation, and sanitized exception export
- `node --test tests/*.test.mjs` — the quote, runtime, dialog-layout, and serialized publisher race
  tests pass together
- `node scripts/update-quotes.mjs` — **13 prices published with 0 refresh errors**
- Preview server responded successfully at `http://127.0.0.1:4180/`.
- Playwright browser checks completed at desktop and 600px:
  - no browser console errors or horizontal overflow
  - IndexedDB persistence after reload
  - three removable examples produced 61 shares and €5,025.34 invested; changing the manual quote
    to €85 recalculated value to €5,185.00 and unrealized return to €159.66, then the sample quote
    was restored to €84.10
  - exact duplicate blocked with matching record visible and no count increase
  - near duplicate exposed the explicit override and did not save automatically
  - validation displayed field-level errors without changing the count
  - Coca-Cola imported as `KO`, USD market, EUR settlement, and 13/13 positions priced
  - the future-dated record remained editable, visible, and absent from chart history
  - holding detail rendered six native SVG chart points and updated on quote save
  - an Akamai daily-history chart rendered 11 close dates from 20 Nov through 7 Dec and 22 chart
    points for the invested/value lines
  - the open app polled the published snapshot, showed the orange first-load baseline, a green 1%
    increase, and a red 2% decrease, and retained the selected 10-minute cadence across reload
  - JSON export contained 3 transactions and 1 quote; importing the same backup skipped all
    3 exact duplicates and disabled the import action
  - an imported AMD holding immediately used the published EUR quote, a saved manual override
    remained authoritative after feed refresh, and **Use scheduled quote** restored the automatic
    price
- Direct `file:` loading was inspected through local Edge DevTools: `logic.js`, `storage.js`, and
  `app.js` loaded, with `Saved with IndexedDB` and no storage warning.

## Limitations

- Quotes are daily/best-effort rather than real-time. The source provider can change symbols,
  currencies, coverage, or availability; unmapped instruments remain manual.
- Historical transaction FX, tax lots, realized-gain reporting, corporate actions, dividends, and
  cross-device synchronization are not modeled.
- Scheduled prices should not be treated as an execution or authoritative NAV source.
- Currency symbols/formatting follow the browser locale; calculations retain decimal input values.
- Data is local to one browser/profile. Export JSON before clearing browser storage or changing
  devices.

## Review captures

The [`screenshots`](screenshots) folder contains the reference input plus final empty, desktop,
mobile, performance, exact-duplicate, and near-duplicate review captures.
