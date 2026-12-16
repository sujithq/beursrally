import assert from "node:assert/strict";
import test from "node:test";
import RuntimeMarket from "../market-runtime.js";

test("persists and resolves an unknown manually mapped instrument locally", () => {
  const transaction = {
    company: "Fabrikam Industrial",
    ticker: "FBRK",
    isin: "GB0000000001",
    exchange: "LSE",
    currency: "GBP",
  };
  const mapping = RuntimeMarket.mappingFromTransaction(transaction, {
    source: "manual",
    status: "manual",
    confidence: 1,
    updatedAt: "2026-12-10T08:00:00.000Z",
  });
  const catalog = RuntimeMarket.mergeCatalogEntries([], [mapping]);
  const resolution = RuntimeMarket.resolveFromCatalog(catalog, {
    isin: transaction.isin,
  });

  assert.equal(resolution.status, "resolved");
  assert.equal(resolution.entry.ticker, "FBRK");
  assert.equal(resolution.entry.exchange, "LSE");
  assert.equal(resolution.entry.quoteCurrency, "GBP");
  assert.equal(resolution.entry.runtimeManaged, true);
});

test("never auto-selects an ambiguous ticker across exchanges", () => {
  const catalog = RuntimeMarket.normalizeCatalog([
    {
      ticker: "ACME",
      quoteSymbol: "ACME.US",
      company: "Contoso North",
      exchange: "NYSE",
      quoteCurrency: "USD",
      provider: "test",
      status: "resolved",
    },
    {
      ticker: "ACME",
      quoteSymbol: "ACME.CA",
      company: "Contoso Canada",
      exchange: "TSX",
      quoteCurrency: "CAD",
      provider: "test",
      status: "resolved",
    },
  ]);
  const ambiguous = RuntimeMarket.resolveFromCatalog(catalog, { ticker: "ACME" });
  const selected = RuntimeMarket.resolveFromCatalog(catalog, {
    ticker: "ACME",
    exchange: "TSX",
  });

  assert.equal(ambiguous.status, "ambiguous");
  assert.equal(ambiguous.candidates.length, 2);
  assert.equal(selected.status, "resolved");
  assert.equal(selected.entry.exchange, "TSX");
});

test("preserves last-known-good quote and history after a runtime failure", () => {
  const now = "2026-12-10T08:00:00.000Z";
  const cache = RuntimeMarket.mergeMarketCache({}, [{
    instrumentId: "ISIN:GB0000000001",
    quote: {
      price: 42,
      currency: "EUR",
      asOf: "2026-12-09T16:00:00.000Z",
      provider: "test-endpoint",
      updatedAt: now,
    },
    history: {
      points: [{ date: "2026-12-09", price: 42 }],
      provider: "test-endpoint",
      generatedAt: now,
      updatedAt: now,
    },
    checkedAt: now,
    updatedAt: now,
  }]);
  const failed = RuntimeMarket.markMarketCacheFailure(
    cache,
    "ISIN:GB0000000001",
    "endpoint unavailable",
    "test-endpoint",
    "2026-12-10T08:05:00.000Z",
  );
  const entry = failed["ISIN:GB0000000001"];

  assert.equal(entry.status, "unavailable");
  assert.equal(entry.quote.price, 42);
  assert.equal(entry.quote.status, "stale");
  assert.equal(entry.history.points.length, 1);
  assert.equal(entry.history.status, "stale");
});

test("manual quotes always override automatic cached quotes", () => {
  const key = "ISIN:GB0000000001::EUR";
  const effective = RuntimeMarket.effectiveQuotes(
    { [key]: { key, price: 42, source: "published" } },
    { [key]: { key, price: 40, source: "user" } },
  );

  assert.equal(effective[key].price, 40);
  assert.equal(effective[key].source, "user");
});

test("marks published quotes stale from market and provider timestamps", () => {
  const now = "2026-12-16T12:00:00.000Z";
  assert.equal(
    RuntimeMarket.publishedQuoteFreshness({
      asOf: "2026-12-15T21:00:00.000Z",
      fetchedAt: "2026-12-16T06:00:00.000Z",
    }, now).stale,
    false,
  );
  const stale = RuntimeMarket.publishedQuoteFreshness({
    asOf: "2026-12-09T21:00:00.000Z",
    fetchedAt: "2026-12-10T06:00:00.000Z",
  }, now);
  assert.equal(stale.stale, true);
  assert.match(stale.reason, /market value is more than 72 hours old/);
  assert.match(stale.reason, /provider snapshot is more than 72 hours old/);
  assert.equal(
    RuntimeMarket.publishedQuoteFreshness({
      asOf: "2026-12-16T06:00:00.000Z",
      fetchedAt: "2026-12-16T06:01:00.000Z",
      stale: true,
    }, now).stale,
    true,
  );
});

test("imports runtime catalog and market cache records without a static source", () => {
  const catalog = RuntimeMarket.normalizeCatalog([{
    key: "ISIN:GB0000000002",
    instrumentId: "ISIN:GB0000000002",
    isin: "GB0000000002",
    ticker: "NWMK",
    quoteSymbol: "NWMK",
    company: "Northwind Markets",
    exchange: "LSE",
    quoteCurrency: "GBP",
    provider: "agent-reviewed",
    status: "resolved",
    confidence: 0.98,
    runtimeManaged: true,
  }]);
  const cache = RuntimeMarket.mergeMarketCache({}, [{
    instrumentId: "ISIN:GB0000000002",
    quote: {
      price: 33,
      currency: "EUR",
      provider: "reviewed-cache",
      asOf: "2026-12-09T16:00:00.000Z",
    },
    history: {
      points: [{ date: "2026-12-09", price: 33 }],
      provider: "reviewed-cache",
    },
  }]);

  assert.equal(
    RuntimeMarket.resolveFromCatalog(catalog, { ticker: "NWMK" }).entry.company,
    "Northwind Markets",
  );
  assert.equal(
    RuntimeMarket.cacheQuotes(cache)["ISIN:GB0000000002"].price,
    33,
  );
  assert.equal(
    RuntimeMarket.cacheHistories(cache)["ISIN:GB0000000002"].points.length,
    1,
  );
});

test("keeps confirmed runtime mappings ahead of newer static bootstrap data", () => {
  const confirmed = RuntimeMarket.normalizeCatalogEntry({
    isin: "GB0000000001",
    ticker: "FBRK",
    exchange: "LSE",
    company: "Fabrikam Industrial",
    quoteCurrency: "GBP",
    provider: "agent-reviewed",
    status: "resolved",
    confidence: 0.98,
    updatedAt: "2026-12-09T08:00:00.000Z",
  });
  const bootstrap = RuntimeMarket.normalizeCatalogEntry({
    isin: "GB0000000001",
    ticker: "FBRK",
    exchange: "",
    company: "Fabrikam stale listing",
    quoteCurrency: "EUR",
    provider: "static-bootstrap",
    status: "resolved",
    confidence: 0.8,
    updatedAt: "2026-12-10T08:00:00.000Z",
  });
  const merged = RuntimeMarket.mergeCatalogEntries([confirmed], [bootstrap]);

  assert.equal(merged[0].exchange, "LSE");
  assert.equal(merged[0].quoteCurrency, "GBP");
  assert.equal(merged[0].provider, "agent-reviewed");
});

test("keeps an explicitly selected endpoint match ahead of an older manual mapping", () => {
  const manual = RuntimeMarket.normalizeCatalogEntry({
    isin: "CA0000000001",
    ticker: "ACME",
    exchange: "NYSE",
    company: "Unconfirmed listing",
    quoteCurrency: "USD",
    provider: "manual",
    status: "manual",
    confidence: 0.5,
    updatedAt: "2026-12-10T08:00:00.000Z",
  });
  const confirmed = RuntimeMarket.normalizeCatalogEntry({
    isin: "CA0000000001",
    ticker: "ACME",
    exchange: "TSX",
    company: "Contoso Canada",
    quoteCurrency: "CAD",
    provider: "runtime-endpoint",
    status: "resolved",
    confidence: 0.9,
    confirmedByUser: true,
    updatedAt: "2026-12-10T08:01:00.000Z",
  });

  const merged = RuntimeMarket.mergeCatalogEntries([manual], [confirmed]);
  assert.equal(merged[0].exchange, "TSX");
  assert.equal(merged[0].quoteCurrency, "CAD");
  assert.equal(merged[0].confirmedByUser, true);
});

test("rejects runtime quotes that are not normalized to reporting EUR", () => {
  assert.equal(
    RuntimeMarket.normalizeRuntimeQuote({
      price: 40,
      currency: "USD",
    }, "ISIN:GB0000000001"),
    null,
  );
});

test("rejects non-canonical market cache object keys", () => {
  assert.equal(RuntimeMarket.normalizeInstrumentId("__proto__"), "");
  assert.equal(
    RuntimeMarket.normalizeMarketCacheEntry({
      instrumentId: "__proto__",
      quote: { price: 10, currency: "EUR" },
    }),
    null,
  );
});

test("runtime endpoint requests contain identifiers only", async () => {
  let request;
  await RuntimeMarket.requestEndpoint(
    "https://resolver.example.test/market",
    "resolve",
    {
      isin: "GB0000000001",
      ticker: "FBRK",
      company: "Fabrikam Industrial",
      exchange: "LSE",
      quoteCurrency: "GBP",
      quantity: 125,
      unitPrice: 9.45,
      fees: 12.3,
    },
    {},
    {
      fetchImpl: async (url, options) => {
        request = { url, body: JSON.parse(options.body) };
        return {
          ok: true,
          text: async () => JSON.stringify({ candidates: [] }),
        };
      },
    },
  );

  const serialized = JSON.stringify(request.body);
  assert.equal(request.url, "https://resolver.example.test/market");
  assert.equal(request.body.operation, "resolve");
  assert.equal(request.body.instrument.isin, "GB0000000001");
  assert.doesNotMatch(serialized, /quantity|unitPrice|fees|9\.45|12\.3|125/);
});

test("quote and history requests omit descriptive company metadata", async () => {
  let request;
  await RuntimeMarket.requestEndpoint(
    "https://resolver.example.test/market",
    "quote",
    {
      isin: "GB0000000001",
      ticker: "FBRK",
      company: "Fabrikam Industrial",
      exchange: "LSE",
      quoteCurrency: "GBP",
    },
    {},
    {
      fetchImpl: async (url, options) => {
        request = JSON.parse(options.body);
        return {
          ok: true,
          text: async () => JSON.stringify({
            instrumentId: "ISIN:GB0000000001",
            quote: {
              price: 10,
              currency: "EUR",
              sourcePrice: 8.2,
              sourceCurrency: "GBP",
            },
          }),
        };
      },
    },
  );

  assert.equal(Object.hasOwn(request.instrument, "company"), false);
  assert.equal(request.instrument.instrumentId, "ISIN:GB0000000001");
});

test("sanitized unresolved export excludes all financial transaction fields", () => {
  const request = RuntimeMarket.buildUnresolvedRequest({
    isin: "GB0000000001",
    ticker: "FBRK",
    company: "Fabrikam Industrial",
    exchange: "LSE",
    quoteCurrency: "GBP",
    reason: "No local or endpoint match",
    quantity: 125,
    unitPrice: 9.45,
    fees: 12.3,
    total: 1_193.55,
    candidates: [{
      ticker: "FBRK",
      company: "Fabrikam Industrial",
      exchange: "LSE",
      quoteCurrency: "GBP",
      provider: "test-resolver",
      sourceUrl: "https://example.test/security?token=secret#details",
    }],
  }, {
    requestedAt: "2026-12-10T08:00:00.000Z",
    endpointConfigured: false,
    source: "unresolved",
  });
  const serialized = JSON.stringify(request);

  for (const key of ["quantity", "unitPrice", "fees", "total"]) {
    assert.equal(Object.hasOwn(request, key), false);
    assert.equal(Object.hasOwn(request.instrument, key), false);
  }
  assert.doesNotMatch(serialized, /1193\.55|9\.45|12\.3|125/);
  assert.equal(request.instrument.isin, "GB0000000001");
  assert.equal(request.instrument.ticker, "FBRK");
  assert.equal(request.instrument.candidates[0].sourceUrl, "https://example.test/security");
});

test("validates optional endpoint URLs without accepting client secrets", () => {
  assert.equal(
    RuntimeMarket.validateEndpointUrl("https://resolver.example.test/market").valid,
    true,
  );
  assert.equal(
    RuntimeMarket.validateEndpointUrl("http://localhost:8787/market").valid,
    true,
  );
  assert.equal(
    RuntimeMarket.validateEndpointUrl("https://user:secret@resolver.example.test/market").valid,
    false,
  );
  assert.equal(
    RuntimeMarket.validateEndpointUrl("https://resolver.example.test/market?api_key=secret").valid,
    false,
  );
  assert.equal(
    RuntimeMarket.sanitizeEvidenceUrl(
      "https://example.test/security?token=secret#details",
    ),
    "https://example.test/security",
  );
});
