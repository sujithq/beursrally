# Request and catalog schema

## Sanitized input

```json
{
  "format": "keystone-unresolved-instrument",
  "version": 1,
  "requestedAt": "2026-12-10T08:00:00.000Z",
  "instrument": {
    "isin": "",
    "ticker": "FBRK",
    "company": "Fabrikam Industrial",
    "exchange": "NYSE",
    "market": "NYSE",
    "quoteCurrency": "USD",
    "securityType": "equity",
    "instrumentType": "equity",
    "valuationType": "market",
    "candidates": []
  },
  "reason": "No exact local or endpoint match",
  "provider": {
    "endpointConfigured": false,
    "source": "unresolved",
    "error": ""
  },
  "privacy": "Identifiers and resolver metadata only"
}
```

Reject a request that contains quantity, unit cost/price, fees, invested capital, value, return,
account identifiers, or other personal financial fields.

## Reviewed catalog output

```json
{
  "format": "keystone-instrument-catalog",
  "version": 2,
  "reviewedAt": "2026-12-10T08:30:00.000Z",
  "instrumentCatalog": [
    {
      "key": "ISIN:US0000000001",
      "instrumentId": "ISIN:US0000000001",
      "isin": "US0000000001",
      "ticker": "FBRK",
      "quoteSymbol": "FBRK",
      "exchange": "NYSE",
      "market": "NYSE",
      "company": "Fabrikam Industrial",
      "quoteCurrency": "USD",
      "securityType": "equity",
      "instrumentType": "equity",
      "valuationType": "market",
      "provider": "agent-reviewed",
      "status": "resolved",
      "confidence": 0.99,
      "sourceUrl": "https://issuer.example/investor-relations",
      "createdAt": "2026-12-10T08:30:00.000Z",
      "updatedAt": "2026-12-10T08:30:00.000Z",
      "resolvedAt": "2026-12-10T08:30:00.000Z",
      "runtimeManaged": true
    }
  ],
  "evidence": [
    {
      "title": "Issuer-listed security identifier",
      "url": "https://issuer.example/investor-relations"
    },
    {
      "title": "Exchange reference",
      "url": "https://exchange.example/instruments/US0000000001"
    }
  ]
}
```

For an ambiguous result, set `status` to `ambiguous`, provide normalized `candidates`, and include
`ambiguityReason`. Never choose a candidate on behalf of the user.

Catalog `securityType` values are `equity`, `etf`, `fund`, or `unknown`. `valuationType` is `market`
for exchange securities and `nav` for open-ended funds. A fund mapping keyed by ISIN leaves `ticker`,
`quoteSymbol`, and `exchange` empty and may set `market` to `Fund / NAV`; do not substitute an
exchange listing for an official fund valuation source.
