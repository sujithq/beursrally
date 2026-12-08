import { readFile, writeFile } from "node:fs/promises";
import {
  convertToEur,
  extractYahooQuote,
  quotesMateriallyChanged,
} from "./quote-utils.mjs";

const rootUrl = new URL("../", import.meta.url);
const sourceConfigUrl = new URL("quote-sources.json", rootUrl);
const outputUrl = new URL("quotes.json", rootUrl);
const yahooBase = "https://query1.finance.yahoo.com/v8/finance/chart/";
const userAgent = "KeystonePortfolioQuoteFeed/1.0";

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

async function fetchYahooChart(symbol) {
  const url = `${yahooBase}${encodeURIComponent(symbol)}?interval=1d&range=5d`;
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": userAgent,
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(20_000),
      });
      if (!response.ok) {
        throw new Error(`Yahoo Finance returned HTTP ${response.status} for ${symbol}`);
      }
      return extractYahooQuote(await response.json());
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await sleep(attempt * 750);
      }
    }
  }

  throw lastError;
}

async function loadPreviousQuotes() {
  try {
    return JSON.parse(await readFile(outputUrl, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

const config = JSON.parse(await readFile(sourceConfigUrl, "utf8"));
const previous = await loadPreviousQuotes();
const previousByKey = new Map(
  (previous?.quotes || []).map((quote) => [quote.instrumentKey, quote]),
);
const checkedAt = new Date().toISOString();
const errors = [];
const rates = {};

for (const [symbol, rateName] of [
  ["EURUSD=X", "usdPerEur"],
  ["GBPEUR=X", "eurPerGbp"],
]) {
  try {
    const rateQuote = await fetchYahooChart(symbol);
    rates[rateName] = rateQuote.sourcePrice;
  } catch (error) {
    errors.push({
      instrumentKey: `FX:${symbol}`,
      symbol,
      message: error.message,
    });
    console.error(`FX refresh failed for ${symbol}: ${error.message}`);
  }
}

const quotes = [];
for (const source of config.sources) {
  try {
    const marketQuote = await fetchYahooChart(source.symbol);
    if (marketQuote.sourceCurrency !== source.sourceCurrency) {
      console.warn(
        `${source.symbol}: expected ${source.sourceCurrency}, Yahoo returned ${marketQuote.sourceCurrency}`,
      );
    }
    const eurPrice = convertToEur(marketQuote, rates);
    quotes.push({
      instrumentKey: source.instrumentKey,
      name: source.name,
      symbol: source.symbol,
      provider: config.provider,
      price: eurPrice,
      currency: config.targetCurrency,
      sourcePrice: Number(marketQuote.sourcePrice.toFixed(8)),
      sourceCurrency: marketQuote.sourceCurrency,
      asOf: marketQuote.asOf,
      exchange: marketQuote.exchange,
      fetchedAt: checkedAt,
      stale: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push({
      instrumentKey: source.instrumentKey,
      symbol: source.symbol,
      message,
    });
    console.error(`Quote refresh failed for ${source.symbol}: ${message}`);
    const fallback = previousByKey.get(source.instrumentKey);
    if (fallback) {
      quotes.push({
        ...fallback,
        checkedAt,
        stale: true,
        error: message,
      });
    }
  }
}

if (!quotes.length) {
  throw new Error("No quote could be published or carried forward");
}

const payload = {
  version: 1,
  status: errors.length ? "partial" : "complete",
  checkedAt,
  provider: {
    name: "Yahoo Finance",
    note: "Best-effort latest regular market value; not a real-time or guaranteed feed.",
  },
  targetCurrency: config.targetCurrency,
  fx: {
    usdPerEur: rates.usdPerEur || null,
    eurPerGbp: rates.eurPerGbp || null,
  },
  quotes,
  errors,
};

if (!quotesMateriallyChanged(previous, payload)) {
  console.log("No material quote change; kept the published snapshot unchanged.");
  process.exit(0);
}

await writeFile(outputUrl, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
console.log(
  `Published ${quotes.length} quotes (${quotes.filter((quote) => quote.stale).length} stale); ` +
  `${errors.length} refresh error${errors.length === 1 ? "" : "s"}.`,
);
