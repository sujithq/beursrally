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
