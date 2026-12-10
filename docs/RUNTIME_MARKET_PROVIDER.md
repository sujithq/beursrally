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
    "quoteCurrency": "USD"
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
      "confidence": 0.99,
      "sourceUrl": "https://example.org/instruments/US0000000001"
    }
  ]
}
```

Ambiguous results are displayed for explicit selection; the client never silently chooses one.

### Quote request

The `operation` is `quote`; its `instrument` contains canonical IDs, ticker/symbol, exchange, market,
and quote currency, but omits descriptive company text. Return an already EUR-normalized price so
browser-side portfolio calculations cannot mix settlement and market currencies:

```json
{
  "provider": "example-pricing",
  "instrumentId": "ISIN:US0000000001",
  "quote": {
    "price": 42.25,
    "currency": "EUR",
    "sourcePrice": 46.1,
    "sourceCurrency": "USD",
    "asOf": "2026-12-09T21:00:00.000Z"
  }
}
```

### History request

The `operation` is `history`. Return daily EUR-normalized closes:

```json
{
  "provider": "example-history",
  "instrumentId": "ISIN:US0000000001",
  "history": {
    "sourceCurrency": "USD",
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
- A missing endpoint never blocks transaction entry, manual mapping, manual quote, import, or export.
- A small serverless proxy is the production-grade option when automatic resolution is required, but
  provisioning one is intentionally outside this static app.
