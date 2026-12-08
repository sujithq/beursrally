import assert from "node:assert/strict";
import test from "node:test";
import { convertToEur, extractYahooQuote, lastFinite } from "../scripts/quote-utils.mjs";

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
