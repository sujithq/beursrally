import { readFile, writeFile } from "node:fs/promises";
import {
  convertToEur,
  extractYahooQuote,
  quotesMateriallyChanged,
} from "./quote-utils.mjs";
import {
  fetchFePrecisionHistory,
  latestFePrecisionNav,
} from "./fe-precision.mjs";

const rootUrl = new URL("../", import.meta.url);
const sourceConfigUrl = new URL("quote-sources.json", rootUrl);
const outputUrl = new URL("quotes.json", rootUrl);
const previousHistoryUrl = new URL("market-history.json", rootUrl);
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

async function loadPreviousHistory() {
  try {
    return JSON.parse(await readFile(previousHistoryUrl, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function sourceSecurityType(source) {
  return source.securityType || source.instrumentType || "unknown";
}

function sourceValuationType(source) {
  return source.valuationType || (sourceSecurityType(source) === "fund" ? "nav" : "market");
}

function fundProviderConfig(source) {
  return source.nav || source.history || null;
}

async function fetchSourceQuote(source) {
  const securityType = sourceSecurityType(source);
  const valuationType = sourceValuationType(source);
  if (securityType !== "fund" && valuationType !== "nav") {
    if (!source.symbol) {
      throw new Error(`No market symbol is configured for ${source.instrumentKey}`);
    }
    return {
      ...await fetchYahooChart(source.symbol),
      provider: "Yahoo Finance chart API",
      sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(source.symbol)}/`,
    };
  }
  const provider = fundProviderConfig(source);
  if (securityType !== "fund" || !provider || provider.provider !== "bny-fe-precision") {
    throw new Error(`No supported NAV provider is configured for fund ${source.instrumentKey}`);
  }
  const fromDate = new Date();
  fromDate.setUTCDate(fromDate.getUTCDate() - 14);
  const history = await fetchFePrecisionHistory(
    provider,
    fromDate.toISOString().slice(0, 10),
    { userAgent },
  );
  return latestFePrecisionNav(history, provider);
}

function historicalFundFallback(source, historyPayload) {
  const provider = fundProviderConfig(source);
  if (sourceSecurityType(source) !== "fund" || !provider?.provider) {
    return null;
  }
  const series = historyPayload?.series?.[source.instrumentKey];
  const point = series?.points?.at(-1);
  const compatibleNavHistory = series?.securityType === "fund" ||
    series?.valuationType === "nav" ||
    series?.historyProvider === provider.provider;
  if (!point || !compatibleNavHistory) {
    return null;
  }
  const rawPoint = series.rawPoints?.find((candidate) => candidate.date === point.date);
  const sourcePrice = rawPoint?.sourcePrice ??
    (series.sourceCurrency === series.currency ? point.price : null);
  if (!Number.isFinite(sourcePrice) || sourcePrice <= 0) {
    return null;
  }
  return {
    instrumentKey: source.instrumentKey,
    name: source.name,
    symbol: null,
    fundCode: provider?.citiCode || null,
    provider: `${series.historyProvider || provider?.provider || "fund"} NAV history`,
    price: point.price,
    currency: series.currency || "EUR",
    sourcePrice,
    sourceCurrency: rawPoint?.sourceCurrency ||
      series.sourceCurrency ||
      provider?.baseCurrency ||
      "EUR",
    asOf: `${point.date}T00:00:00.000Z`,
    valuationDate: point.date,
    exchange: "",
    sourceUrl: provider?.sourceUrl || series.sourceUrl || null,
    securityType: "fund",
    instrumentType: "fund",
    valuationType: "nav",
    fetchedAt: historyPayload.generatedAt || null,
    stale: true,
  };
}

const config = JSON.parse(await readFile(sourceConfigUrl, "utf8"));
const previous = await loadPreviousQuotes();
const previousHistory = await loadPreviousHistory();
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
    const securityType = sourceSecurityType(source);
    const valuationType = sourceValuationType(source);
    const marketQuote = await fetchSourceQuote(source);
    if (marketQuote.sourceCurrency !== source.sourceCurrency) {
      console.warn(
        `${source.symbol || source.instrumentKey}: expected ${
          source.sourceCurrency
        }, provider returned ${marketQuote.sourceCurrency}`,
      );
    }
    const eurPrice = convertToEur(marketQuote, rates);
    quotes.push({
      instrumentKey: source.instrumentKey,
      name: source.name,
      symbol: securityType === "fund" ? null : source.symbol,
      fundCode: securityType === "fund" ? marketQuote.symbol || null : null,
      provider: marketQuote.provider || config.provider,
      price: eurPrice,
      currency: config.targetCurrency,
      sourcePrice: Number(marketQuote.sourcePrice.toFixed(8)),
      sourceCurrency: marketQuote.sourceCurrency,
      asOf: marketQuote.asOf,
      exchange: marketQuote.exchange,
      sourceUrl: marketQuote.sourceUrl || "",
      securityType,
      instrumentType: securityType,
      valuationType,
      valuationDate: marketQuote.valuationDate || marketQuote.asOf.slice(0, 10),
      fetchedAt: checkedAt,
      stale: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    errors.push({
      instrumentKey: source.instrumentKey,
      symbol: sourceSecurityType(source) === "fund"
        ? fundProviderConfig(source)?.citiCode || source.instrumentKey
        : source.symbol,
      message,
    });
    console.error(`Quote refresh failed for ${source.symbol || source.instrumentKey}: ${message}`);
    let fallback = previousByKey.get(source.instrumentKey);
    if (
      sourceSecurityType(source) === "fund" &&
      (fallback?.securityType !== "fund" || fallback?.valuationType !== "nav")
    ) {
      fallback = null;
    }
    fallback = fallback || historicalFundFallback(source, previousHistory);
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
    name: "Mixed market and fund NAV providers",
    note: "Best-effort daily NAVs and latest regular market values; not a real-time or guaranteed feed.",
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
