import { readFile, writeFile } from "node:fs/promises";
import {
  convertToEur,
  extractFePrecisionHistory,
  extractYahooHistory,
} from "./quote-utils.mjs";

const rootUrl = new URL("../", import.meta.url);
const sourceConfigUrl = new URL("quote-sources.json", rootUrl);
const outputUrl = new URL("market-history.json", rootUrl);
const yahooBase = "https://query1.finance.yahoo.com/v8/finance/chart/";
const userAgent = "KeystonePortfolioHistoryFeed/1.0";
const HISTORY_START = "2026-11-17";
const INCREMENTAL_LOOKBACK_DAYS = 14;

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function dateAtUtcMidnight(value) {
  const date = new Date(value);
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

async function fetchYahooHistory(symbol, fromDate) {
  const period1 = Math.floor(dateAtUtcMidnight(fromDate).getTime() / 1000);
  const period2 = Math.floor((Date.now() + 24 * 60 * 60 * 1000) / 1000);
  const url = `${yahooBase}${encodeURIComponent(symbol)}?interval=1d&period1=${period1}&period2=${period2}`;
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": userAgent,
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(`Yahoo Finance history returned HTTP ${response.status} for ${symbol}`);
      }
      return {
        ...extractYahooHistory(await response.json()),
        provider: "yahoo-finance",
        sourceUrl: `https://finance.yahoo.com/quote/${encodeURIComponent(symbol)}/history/`,
      };
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await sleep(attempt * 750);
      }
    }
  }

  throw lastError;
}

function fePrecisionDate(value) {
  const date = dateAtUtcMidnight(value);
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(date).replaceAll(",", "");
}

async function fetchFePrecisionHistory(source, fromDate) {
  const history = source.history;
  const request = {
    GrsProjectId: history.projectId,
    ProjectName: history.projectName,
    ToolId: history.toolId,
    LanguageId: history.languageId,
    LanguageCode: history.languageCode,
    OverrideDocumentCountryCode: null,
    forSaleIn: "",
    FSIexclCT: "",
    UnitHistoryFilters: {
      CitiCode: history.citiCode,
      Universe: history.universe,
      TypeCode: history.typeCode,
      BaseCurrency: history.baseCurrency,
      PriceType: history.priceType,
      TimePeriod: null,
      StartDate: fePrecisionDate(fromDate),
      EndDate: fePrecisionDate(new Date()),
    },
  };
  const url = new URL(history.historyUrl);
  url.searchParams.set("jsonString", JSON.stringify(request));
  let lastError;

  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetch(url, {
        headers: {
          "User-Agent": userAgent,
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(30_000),
      });
      if (!response.ok) {
        throw new Error(
          `${history.provider} history returned HTTP ${response.status} for ${history.citiCode}`,
        );
      }
      return {
        ...extractFePrecisionHistory(await response.json()),
        provider: history.provider,
        symbol: history.citiCode,
        sourceUrl: history.sourceUrl,
      };
    } catch (error) {
      lastError = error;
      if (attempt < 3) {
        await sleep(attempt * 750);
      }
    }
  }

  throw lastError;
}

function historyProviderFor(source) {
  return source.history?.provider || "yahoo-finance";
}

async function fetchSourceHistory(source, fromDate) {
  if (source.history?.provider === "bny-fe-precision") {
    return fetchFePrecisionHistory(source, fromDate);
  }
  return fetchYahooHistory(source.symbol, fromDate);
}

async function loadPreviousHistory() {
  try {
    return JSON.parse(await readFile(outputUrl, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function rateForDate(series, date) {
  if (!series.length) {
    throw new Error(`No FX history is available for ${date}`);
  }
  let low = 0;
  let high = series.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    if (series[middle].date <= date) {
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (high < 0) {
    return series[0].sourcePrice;
  }
  return series[high].sourcePrice;
}

function fromDateForSeries(previousSeries) {
  if (!previousSeries?.points?.length) {
    return HISTORY_START;
  }
  const latest = previousSeries.points.at(-1).date;
  const date = dateAtUtcMidnight(latest);
  date.setUTCDate(date.getUTCDate() - INCREMENTAL_LOOKBACK_DAYS);
  return date.toISOString().slice(0, 10);
}

function normalizeAndMerge(previousPoints, refreshedPoints) {
  const byDate = new Map(
    (previousPoints || [])
      .filter((point) => point.date >= HISTORY_START)
      .map((point) => [point.date, point]),
  );
  for (const point of refreshedPoints) {
    byDate.set(point.date, point);
  }
  return [...byDate.values()].sort((left, right) => left.date.localeCompare(right.date));
}

function quoteSeriesChanged(previousSeries, nextPoints, status, errorMessages, historyProvider) {
  if (
    !previousSeries ||
    previousSeries.status !== status ||
    previousSeries.historyProvider !== historyProvider
  ) {
    return true;
  }
  const previousPoints = previousSeries.points || [];
  if (previousPoints.length !== nextPoints.length) {
    return true;
  }
  for (let index = 0; index < nextPoints.length; index += 1) {
    if (
      previousPoints[index].date !== nextPoints[index].date ||
      previousPoints[index].price !== nextPoints[index].price
    ) {
      return true;
    }
  }
  const oldError = previousSeries.error ? [previousSeries.error] : [];
  return JSON.stringify(oldError) !== JSON.stringify(errorMessages);
}

const config = JSON.parse(await readFile(sourceConfigUrl, "utf8"));
const previous = await loadPreviousHistory();
const previousSeries = previous?.series || {};
const checkedAt = new Date().toISOString();

const fxStarts = [
  previousSeries["FX:EURUSD=X"]?.points?.length
    ? fromDateForSeries(previousSeries["FX:EURUSD=X"])
    : HISTORY_START,
  previousSeries["FX:GBPEUR=X"]?.points?.length
    ? fromDateForSeries(previousSeries["FX:GBPEUR=X"])
    : HISTORY_START,
];
const [eurUsd, gbpEur] = await Promise.all([
  fetchYahooHistory("EURUSD=X", fxStarts[0]),
  fetchYahooHistory("GBPEUR=X", fxStarts[1]),
]);
const rates = {
  usd: normalizeAndMerge(previousSeries["FX:EURUSD=X"]?.sourcePoints, eurUsd.points),
  gbp: normalizeAndMerge(previousSeries["FX:GBPEUR=X"]?.sourcePoints, gbpEur.points),
};
const series = {
  "FX:EURUSD=X": {
    symbol: "EURUSD=X",
    sourceCurrency: "USD",
    sourcePoints: rates.usd,
  },
  "FX:GBPEUR=X": {
    symbol: "GBPEUR=X",
    sourceCurrency: "EUR",
    sourcePoints: rates.gbp,
  },
};
const errors = [];
let materialChange = !previous;

for (const source of config.sources) {
  const oldSeries = previousSeries[source.instrumentKey];
  const historyProvider = historyProviderFor(source);
  const providerChanged = oldSeries?.historyProvider
    ? oldSeries.historyProvider !== historyProvider
    : historyProvider !== "yahoo-finance";
  const fromDate = providerChanged || !oldSeries
    ? HISTORY_START
    : fromDateForSeries(oldSeries);
  try {
    const refreshed = await fetchSourceHistory(source, fromDate);
    const candidates = normalizeAndMerge(
      providerChanged ? [] : oldSeries?.rawPoints,
      refreshed.points,
    );
    const convertedPoints = candidates.map((point) => {
      const ratesForDay = {
        usdPerEur: rateForDate(rates.usd, point.date),
        eurPerGbp: rateForDate(rates.gbp, point.date),
      };
      const price = convertToEur({
        sourcePrice: point.sourcePrice,
        sourceCurrency: point.sourceCurrency,
      }, ratesForDay);
      return {
        date: point.date,
        price,
      };
    });
    const nextSeries = {
      name: source.name,
      symbol: refreshed.symbol || source.symbol,
      sourceCurrency: refreshed.sourceCurrency,
      currency: config.targetCurrency,
      historyProvider: refreshed.provider,
      sourceUrl: refreshed.sourceUrl || null,
      status: "complete",
      rawPoints: candidates,
      points: convertedPoints,
      lastDate: convertedPoints.at(-1).date,
    };
    materialChange = quoteSeriesChanged(
      oldSeries,
      convertedPoints,
      "complete",
      [],
      refreshed.provider,
    ) || materialChange;
    series[source.instrumentKey] = nextSeries;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const historySymbol = source.history?.citiCode || source.symbol;
    errors.push({
      instrumentKey: source.instrumentKey,
      symbol: historySymbol,
      message,
    });
    console.error(`History refresh failed for ${historySymbol}: ${message}`);
    if (oldSeries) {
      series[source.instrumentKey] = {
        ...oldSeries,
        status: "stale",
        error: message,
      };
      materialChange = oldSeries.status !== "stale" || oldSeries.error !== message || materialChange;
    }
  }
}

if (!materialChange) {
  console.log("No material market-history change; kept the published history unchanged.");
  process.exit(0);
}

const payload = {
  version: 1,
  status: errors.length ? "partial" : "complete",
  generatedAt: checkedAt,
  historyStart: HISTORY_START,
  targetCurrency: config.targetCurrency,
  series,
  errors,
};
await writeFile(outputUrl, `${JSON.stringify(payload)}\n`, "utf8");
console.log(`Published daily history for ${Object.keys(series).length - 2} instruments; ${errors.length} errors.`);
