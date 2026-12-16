---
name: instrument-resolution
description: Use this skill whenever the user provides a Keystone unresolved-instrument request or asks to identify an ambiguous ISIN, ticker, exchange, market, or quote currency. Research the security identity only; never inspect or infer transaction quantities, costs, fees, prices, holdings, or personal financial data.
---

# Instrument resolution

Resolve one sanitized Keystone Portfolio instrument request into a reviewable, importable local catalog
suggestion. This is an exception path for identifiers that the browser runtime catalog or configured
resolver could not identify confidently. Do not modify `quote-sources.json`, `quotes.json`,
`market-history.json`, or portfolio transactions.

## Prerequisites

- A `keystone-unresolved-instrument` JSON request exported by the app
- Web search/fetch access to independent issuer, exchange, fund-manager, or market-reference pages
- No authentication, paid market-data access, or cloud resource is required

## Workflow

1. Read the request and retain only `instrument`, `reason`, and `provider` metadata.
   Reject unexpected amount-like fields instead of using or forwarding them.
2. Search first by exact ISIN. Independently verify:
   - legal security/fund name
   - ticker and quote symbol
   - primary exchange/market
   - quote currency
   - whether the identifier is an equity, ETF, fund share class, or other instrument
   - the valuation model: exchange `market` value or official fund `nav`
   For an open-ended fund, leave `ticker`, `quoteSymbol`, and `exchange` empty unless they are
   separately verified identity metadata. An exchange listing is not a substitute for NAV.
3. Search a second independent source. For conflicts, do not pick a winner from popularity alone;
   list the conflict and lower confidence.
4. Produce one recommendation only when the ISIN/ticker/exchange/currency evidence agrees. Otherwise
   return an `ambiguous` result with explicit candidates for the user to confirm.
5. Set `provider` to `agent-reviewed`, record `sourceUrl` values, and use a confidence from `0` to
   `1` that reflects source agreement.
6. Return an importable `keystone-instrument-catalog` JSON document using the schema in
   [REQUEST_SCHEMA.md](references/REQUEST_SCHEMA.md). Do not include transaction, quote, or price data.

## Error handling

| Condition | Action |
| --- | --- |
| ISIN and ticker point to different securities | Return `ambiguous`; do not select either |
| Multiple share classes share a name | Require exact ISIN and currency/exchange evidence |
| Search results disagree on currency | Return no mapping and state the conflict |
| Fund provider is found but its share-class ISIN is not verified | Keep unresolved |
| Only an exchange listing is found for an open-ended fund | Keep unresolved; do not return a NAV mapping |
| Request contains amount-like fields | Refuse to process those fields and ask for a freshly exported request |
| No reliable independent source exists | Return `unresolved` with the research performed |

## Output

Return one concise Markdown summary followed by the complete importable JSON in a code block. The JSON
must contain only catalog metadata and source references.

The summary states:

- exact security identified, or why it remains ambiguous
- exchange and quote currency, or the absence of an exchange for a NAV-priced fund
- security type and valuation type
- confidence and independent evidence
- any required user confirmation

## Post-run reflection

Record whether the local catalog schema was sufficient, whether the evidence fields were decisive,
and what ambiguity signal would improve future resolution. Never add financial transaction data to
the request or the result.

## References

- [Request and catalog schema](references/REQUEST_SCHEMA.md)
- [Runtime market provider contract](../../../docs/RUNTIME_MARKET_PROVIDER.md)
