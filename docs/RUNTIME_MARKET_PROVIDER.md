# Runtime market provider

Keystone Portfolio is a static, private-by-design web app. Its instrument catalog, provider settings,
latest quotes, and daily history are stored in the current browser's IndexedDB (with a localStorage
fallback). No portfolio transaction, quantity, cost, fee, or amount is sent to a resolver.

## Browser capability boundary

The current [Yahoo Finance search endpoint](https://query1.finance.yahoo.com/v1/finance/search?q=KO)
and [chart endpoint](https://query1.finance.yahoo.com/v8/finance/chart/KO) return useful server-side
JSON but do not permit the GitHub Pages origin through CORS. Stooq's
[current CSV endpoint](https://stooq.com/q/d/l/?s=ko.us&i=d) is browser-gated. These endpoints were
verified from the deployed browser origin on 10 Dec 2026. A third-party CORS proxy would receive the
requested identifiers and is therefore not enabled silently.

Normal use does not require a backend. Unknown instruments can be saved with a manually confirmed
ticker, exchange/market, and quote currency, and a manual EUR quote always remains available.
An optional HTTPS endpoint can provide automatic resolution and market data.

Scheduled data can come from more than one provider. Exchange-listed instruments use Yahoo Finance.
The BNY Mellon Brazil Equity Fund uses official NAV history from the BNY/FE Precision source linked
in [`quote-sources.json`](../quote-sources.json), not an exchange-listed proxy. A source marked
`securityType: "fund"` or `valuationType: "nav"` must never fall back to Yahoo Finance merely because
a symbol exists.

## Endpoint configuration

Store only an endpoint URL with no credentials, API key, token, username, password, fragment, or
secret-bearing query string. The app sends `POST` requests with `credentials: omit` and a 12-second
timeout. The endpoint must allow CORS for the deployed app origin.

### Resolve request

```json
{
  "version": 1,
  "operation": "resolve",
  "instrument": {
    "instrumentId": "",
    "isin": "US0000000001",
    "ticker": "ACME",
    "company": "Fabrikam",
    "quoteSymbol": "ACME",
    "exchange": "NYSE",
    "market": "NYSE",
    "quoteCurrency": "USD",
    "securityType": "equity",
    "instrumentType": "equity",
    "valuationType": "market"
  }
}
```

Return zero or more candidates:

```json
{
  "provider": "example-resolver",
  "candidates": [
    {
      "instrumentId": "ISIN:US0000000001",
      "isin": "US0000000001",
      "ticker": "ACME",
      "quoteSymbol": "ACME",
      "company": "Fabrikam",
      "exchange": "NYSE",
      "market": "NYSE",
      "quoteCurrency": "USD",
      "securityType": "equity",
      "instrumentType": "equity",
      "valuationType": "market",
      "confidence": 0.99,
      "sourceUrl": "https://example.org/instruments/US0000000001"
    }
  ]
}
```

Ambiguous results are displayed for explicit selection; the client never silently chooses one.

### Quote request

The `operation` is `quote`; its `instrument` contains canonical IDs, ticker/symbol, exchange, market,
quote currency, security type, and valuation type, but omits descriptive company text. Return an
already EUR-normalized price so browser-side portfolio calculations cannot mix settlement and market
currencies. Funds carry `securityType: "fund"` and `valuationType: "nav"` with an actual NAV
valuation date; ticker and exchange should be empty:

```json
{
  "provider": "example-pricing",
  "instrumentId": "ISIN:US0000000001",
  "quote": {
    "price": 42.25,
    "currency": "EUR",
    "sourcePrice": 46.1,
    "sourceCurrency": "USD",
    "asOf": "2026-12-09T21:00:00.000Z",
    "valuationDate": "2026-12-09",
    "securityType": "equity",
    "instrumentType": "equity",
    "valuationType": "market"
  }
}
```

### History request

The `operation` is `history`. Return daily EUR-normalized closes for market securities or daily
EUR-normalized NAV values for funds:

```json
{
  "provider": "example-history",
  "instrumentId": "ISIN:US0000000001",
  "history": {
    "sourceCurrency": "USD",
    "securityType": "equity",
    "instrumentType": "equity",
    "valuationType": "market",
    "generatedAt": "2026-12-09T23:00:00.000Z",
    "points": [
      {
        "date": "2026-12-08",
        "price": 41.9,
        "sourcePrice": 45.72,
        "sourceCurrency": "USD"
      }
    ]
  }
}
```

## Failure behavior

- Responses are limited to 2 MB, 20 resolver candidates, and 5,000 history points.
- Redirects are rejected and requests omit credentials.
- A failed refresh retains the previous quote/history and marks it stale with the error.
- A failed NAV refresh retains only a prior NAV-compatible value or official NAV history. It does
  not reinterpret an exchange-listed proxy as fund NAV.
- Published market values are stale after 72 hours; fund NAVs allow five calendar days.
- A missing endpoint never blocks transaction entry, manual mapping, manual quote, import, or export.
- A small serverless proxy is the production-grade option when automatic resolution is required, but
  provisioning one is intentionally outside this static app.
