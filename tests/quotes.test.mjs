import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  convertToEur,
  extractFePrecisionHistory,
  extractYahooHistory,
  extractYahooQuote,
  lastFinite,
  quotesMateriallyChanged,
} from "../scripts/quote-utils.mjs";
import {
  fetchFePrecisionHistory,
  fePrecisionRequest,
  latestFePrecisionNav,
} from "../scripts/fe-precision.mjs";

test("extracts a regular market quote and normalizes GBX to GBP", () => {
  const quote = extractYahooQuote({
    chart: {
      result: [{
        meta: {
          symbol: "SWDA.L",
          currency: "GBp",
          regularMarketPrice: 10739,
          regularMarketTime: 1_767_000_000,
          exchangeName: "LSE",
          instrumentType: "ETF",
        },
        timestamp: [1_767_000_000],
        indicators: { quote: [{ close: [10739] }] },
      }],
    },
  });

  assert.equal(quote.sourceCurrency, "GBP");
  assert.equal(quote.sourcePrice, 107.39);
});

test("falls back to the latest finite close", () => {
  const quote = extractYahooQuote({
    chart: {
      result: [{
        meta: {
          symbol: "AKAM",
          currency: "USD",
          regularMarketPrice: null,
          regularMarketTime: 1_767_000_000,
          exchangeName: "NMS",
          instrumentType: "EQUITY",
        },
        timestamp: [1_766_913_600, 1_767_000_000],
        indicators: { quote: [{ close: [106.2, null] }] },
      }],
    },
  });

  assert.equal(quote.sourcePrice, 106.2);
});

test("converts USD and GBP quotes to EUR", () => {
  assert.equal(
    convertToEur({ sourcePrice: 109, sourceCurrency: "USD" }, { usdPerEur: 1.09 }),
    100,
  );
  assert.equal(
    convertToEur({ sourcePrice: 100, sourceCurrency: "GBP" }, { eurPerGbp: 1.2 }),
    120,
  );
  assert.equal(
    convertToEur({ sourcePrice: 50, sourceCurrency: "EUR" }, {}),
    50,
  );
});

test("maps Coca-Cola as KO in USD and converts the market quote to EUR", async () => {
  const config = JSON.parse(
    await readFile(new URL("../quote-sources.json", import.meta.url), "utf8"),
  );
  const source = config.sources.find(
    (candidate) => candidate.instrumentKey === "ISIN:US1912161007::EUR",
  );
  assert.deepEqual(
    {
      name: source?.name,
      symbol: source?.symbol,
      sourceCurrency: source?.sourceCurrency,
    },
    {
      name: "The Coca-Cola Company",
      symbol: "KO",
      sourceCurrency: "USD",
    },
  );
  const marketQuote = extractYahooQuote({
    chart: {
      result: [{
        meta: {
          symbol: "KO",
          currency: "USD",
          regularMarketPrice: 69.6,
          regularMarketTime: 1_783_987_200,
          exchangeName: "NYQ",
          instrumentType: "EQUITY",
        },
        timestamp: [1_783_987_200],
        indicators: { quote: [{ close: [69.6] }] },
      }],
    },
  });
  assert.equal(
    convertToEur(marketQuote, { usdPerEur: 1.16 }),
    60,
  );
});

test("classifies BNY Brazil Equity as an ISIN-priced fund NAV", async () => {
  const config = JSON.parse(
    await readFile(new URL("../quote-sources.json", import.meta.url), "utf8"),
  );
  const source = config.sources.find(
    (candidate) => candidate.instrumentKey === "ISIN:IE00B23S7K36::EUR",
  );

  assert.equal(source.name, "BNY Mellon Brazil Equity Fund EUR A Acc");
  assert.equal(source.securityType, "fund");
  assert.equal(source.valuationType, "nav");
  assert.equal(source.symbol, undefined);
  assert.equal(source.nav.provider, "bny-fe-precision");
  assert.equal(source.nav.citiCode, "A2H4");
  assert.doesNotMatch(JSON.stringify(source), /HZ5R\.MU/i);
});

test("builds and converts the official FE Precision fund NAV quote", () => {
  const config = {
    sourceUrl: "https://www.bny.com/investments/nl/en/intermediary/fund/example/",
    historyUrl: "https://digital.feprecisionplus.com/fund-history",
    projectId: 95400155,
    projectName: "bnymchintermediary",
    toolId: 16,
    languageId: 4,
    languageCode: "de-de",
    citiCode: "A2H4",
    universe: "DC",
    typeCode: "FDC:A2H4",
    baseCurrency: "EUR",
    priceType: 2,
  };
  const request = fePrecisionRequest(config, "2026-12-01", new Date("2026-12-16T00:00:00Z"));
  assert.equal(request.UnitHistoryFilters.CitiCode, "A2H4");
  assert.equal(request.UnitHistoryFilters.BaseCurrency, "EUR");
  const nav = latestFePrecisionNav({
    points: [{
      date: "2026-12-14",
      sourcePrice: 1.5717,
      sourceCurrency: "EUR",
    }],
  }, config);

  assert.equal(nav.sourcePrice, 1.5717);
  assert.equal(nav.valuationType, "nav");
  assert.equal(nav.valuationDate, "2026-12-14");
  assert.equal(nav.securityType, "fund");
  assert.equal(nav.asOf, "2026-12-14T00:00:00.000Z");
  assert.equal(nav.exchange, "");
  assert.equal(nav.symbol, "A2H4");
  assert.equal(Number((convertToEur(nav, {}) * 3_083).toFixed(2)), 4_845.55);
});

test("calls the configured BNY FE Precision history endpoint", async () => {
  const config = JSON.parse(
    await readFile(new URL("../quote-sources.json", import.meta.url), "utf8"),
  );
  const source = config.sources.find(
    (candidate) => candidate.instrumentKey === "ISIN:IE00B23S7K36::EUR",
  );
  let requestedUrl;
  const history = await fetchFePrecisionHistory(source.nav, "2026-12-01", {
    endDate: new Date("2026-12-16T00:00:00.000Z"),
    fetchImpl: async (url) => {
      requestedUrl = new URL(url);
      return {
        ok: true,
        json: async () => ({
          DataList: [{
            Price: {
              PriceDate: "2026-12-14T00:00:00+00:00",
              Price: { Amount: 1.5717, Currency: "EUR" },
            },
          }],
        }),
      };
    },
  });
  const request = JSON.parse(requestedUrl.searchParams.get("jsonString"));

  assert.equal(requestedUrl.origin, "https://digital.feprecisionplus.com");
  assert.equal(
    requestedUrl.pathname,
    "/bnymchintermediary/de-de/bnym/DownloadTool/GetPriceHistory",
  );
  assert.equal(request.GrsProjectId, 95400155);
  assert.equal(request.UnitHistoryFilters.CitiCode, "A2H4");
  assert.equal(history.points.at(-1).sourcePrice, 1.5717);
  assert.equal(history.sourceUrl, source.nav.sourceUrl);
});

test("rejects conversion when the required FX rate is unavailable", () => {
  assert.throws(
    () => convertToEur({ sourcePrice: 100, sourceCurrency: "USD" }, {}),
    /USD\/EUR conversion is unavailable/,
  );
});

test("lastFinite ignores null and zero values", () => {
  assert.equal(lastFinite([null, 0, 12.5, null]), 12.5);
  assert.equal(lastFinite([null, 0]), null);
});

test("extracts daily historical closes in source currency", () => {
  const history = extractYahooHistory({
    chart: {
      result: [{
        meta: {
          symbol: "CYSE.L",
          currency: "GBp",
        },
        timestamp: [1_767_000_000, 1_767_086_400],
        indicators: {
          quote: {
            0: { close: [3935, null] },
          },
        },
      }],
    },
  });

  assert.equal(history.points.length, 1);
  assert.equal(history.points[0].sourcePrice, 39.35);
  assert.equal(history.points[0].sourceCurrency, "GBP");
});

test("extracts official FE Precision fund NAV history in date order", () => {
  const history = extractFePrecisionHistory({
    DataList: [
      {
        Price: {
          PriceDate: "2026-12-07T00:00:00+00:00",
          Price: { Amount: 1.6081, Currency: "EUR" },
        },
      },
      {
        Price: {
          PriceDate: "2026-11-17T00:00:00+00:00",
          Price: { Amount: 1.57, Currency: "EUR" },
        },
      },
      {
        Price: {
          PriceDate: "2026-11-16T00:00:00+00:00",
          Price: { Amount: null, Currency: "EUR" },
        },
      },
    ],
  });

  assert.deepEqual(history.points, [
    { date: "2026-11-17", sourcePrice: 1.57, sourceCurrency: "EUR" },
    { date: "2026-12-07", sourcePrice: 1.6081, sourceCurrency: "EUR" },
  ]);
  assert.equal(history.sourceCurrency, "EUR");
});

test("ignores timestamp-only quote snapshot refreshes", () => {
  const previous = {
    status: "complete",
    targetCurrency: "EUR",
    quotes: [{
      instrumentKey: "ISIN:US0079031078::EUR",
      symbol: "AMD",
      price: 395,
      currency: "EUR",
      sourcePrice: 428.69,
      sourceCurrency: "USD",
      asOf: "2026-12-07T21:00:00.000Z",
      exchange: "NMS",
      stale: false,
    }],
    errors: [],
  };
  const next = {
    ...previous,
    checkedAt: "2026-12-08T13:00:00.000Z",
    quotes: previous.quotes.map((quote) => ({
      ...quote,
      asOf: "2026-12-08T13:00:00.000Z",
      fetchedAt: "2026-12-08T13:00:00.000Z",
    })),
  };

  assert.equal(quotesMateriallyChanged(previous, next), false);
  next.quotes[0] = { ...next.quotes[0], price: 396 };
  assert.equal(quotesMateriallyChanged(previous, next), true);
});

test("detects a market-to-NAV provider migration even when the price is unchanged", () => {
  const previous = {
    status: "complete",
    targetCurrency: "EUR",
    quotes: [{
      instrumentKey: "ISIN:IE00B23S7K36::EUR",
      symbol: "HZ5R.MU",
      provider: "Yahoo Finance chart API",
      price: 1.5717,
      currency: "EUR",
      sourcePrice: 1.5717,
      sourceCurrency: "EUR",
      exchange: "MUN",
      securityType: "equity",
      valuationType: "market",
      stale: false,
    }],
    errors: [],
  };
  const next = {
    ...previous,
    quotes: [{
      ...previous.quotes[0],
      symbol: null,
      fundCode: "A2H4",
      provider: "BNY FE Precision NAV",
      exchange: "",
      sourceUrl: "https://www.bny.com/investments/nl/en/intermediary/fund/example/",
      securityType: "fund",
      instrumentType: "fund",
      valuationType: "nav",
      valuationDate: "2026-12-14",
    }],
  };

  assert.equal(quotesMateriallyChanged(previous, next), true);
});
