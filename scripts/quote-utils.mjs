const FINITE_PRICE_EPSILON = 1e-12;

function normalizeMarketCurrency(currency, price) {
  const raw = String(currency || "");
  const upper = raw.toUpperCase();
  if (raw === "GBp" || upper === "GBX" || upper === "GBPX") {
    return { currency: "GBP", price: Number(price) / 100 };
  }
  return { currency: upper, price: Number(price) };
}

export function lastFinite(values) {
  if (!Array.isArray(values)) {
    return null;
  }
  for (let index = values.length - 1; index >= 0; index -= 1) {
    const value = Number(values[index]);
    if (Number.isFinite(value) && value > FINITE_PRICE_EPSILON) {
      return value;
    }
  }
  return null;
}

export function extractYahooQuote(chartResponse) {
  const result = chartResponse?.chart?.result?.[0];
  if (!result?.meta) {
    throw new Error(`Yahoo Finance returned no chart result: ${chartResponse?.chart?.error?.description || "unknown error"}`);
  }

  const meta = result.meta;
  const regularPrice = Number(meta.regularMarketPrice);
  const closePrice = lastFinite(result.indicators?.quote?.[0]?.close);
  const price = Number.isFinite(regularPrice) && regularPrice > FINITE_PRICE_EPSILON
    ? regularPrice
    : closePrice;
  if (!Number.isFinite(price) || price <= FINITE_PRICE_EPSILON) {
    throw new Error(`Yahoo Finance returned no usable price for ${meta.symbol || "unknown symbol"}`);
  }

  const marketTime = Number(meta.regularMarketTime);
  const timestamps = result.timestamp || [];
  const fallbackTime = timestamps.length ? Number(timestamps[timestamps.length - 1]) : NaN;
  const asOfUnix = Number.isFinite(marketTime) ? marketTime : fallbackTime;
  if (!Number.isFinite(asOfUnix)) {
    throw new Error(`Yahoo Finance returned no market timestamp for ${meta.symbol || "unknown symbol"}`);
  }

  const normalized = normalizeMarketCurrency(meta.currency, price);
  const currency = normalized.currency;
  const normalizedPrice = normalized.price;
  if (!currency) {
    throw new Error(`Yahoo Finance returned no currency for ${meta.symbol || "unknown symbol"}`);
  }

  return {
    symbol: meta.symbol,
    sourcePrice: normalizedPrice,
    sourceCurrency: currency,
    asOf: new Date(asOfUnix * 1000).toISOString(),
    exchange: meta.exchangeName || "",
    instrumentType: meta.instrumentType || "",
  };
}

export function extractYahooHistory(chartResponse) {
  const result = chartResponse?.chart?.result?.[0];
  if (!result?.meta) {
    throw new Error(`Yahoo Finance returned no historical chart result: ${
      chartResponse?.chart?.error?.description || "unknown error"
    }`);
  }
  const timestamps = result.timestamp || [];
  const closes = result.indicators?.quote?.[0]?.close || [];
  const points = [];

  timestamps.forEach((timestamp, index) => {
    const close = Number(closes[index]);
    if (!Number.isFinite(close) || close <= FINITE_PRICE_EPSILON) {
      return;
    }
    const normalized = normalizeMarketCurrency(result.meta.currency, close);
    points.push({
      date: new Date(Number(timestamp) * 1000).toISOString().slice(0, 10),
      sourcePrice: normalized.price,
      sourceCurrency: normalized.currency,
    });
  });

  if (!points.length) {
    throw new Error(`Yahoo Finance returned no historical closes for ${
      result.meta.symbol || "unknown symbol"
    }`);
  }

  return {
    symbol: result.meta.symbol,
    sourceCurrency: points.at(-1).sourceCurrency,
    points,
  };
}

export function extractFePrecisionHistory(response) {
  if (!Array.isArray(response?.DataList)) {
    throw new Error(`FE Precision returned no fund history: ${
      response?.ResponseMessage || "unknown error"
    }`);
  }

  const pointsByDate = new Map();
  for (const row of response.DataList) {
    const datedPrice = row?.Price;
    const value = datedPrice?.Price?.Amount;
    const currency = datedPrice?.Price?.Currency || datedPrice?.Currency_UnitLevel;
    const date = String(datedPrice?.PriceDate || "").slice(0, 10);
    const numericValue = Number(value);
    if (!date || !Number.isFinite(numericValue) || numericValue <= FINITE_PRICE_EPSILON) {
      continue;
    }
    const normalized = normalizeMarketCurrency(currency, numericValue);
    if (!normalized.currency) {
      continue;
    }
    pointsByDate.set(date, {
      date,
      sourcePrice: normalized.price,
      sourceCurrency: normalized.currency,
    });
  }

  const points = [...pointsByDate.values()]
    .sort((left, right) => left.date.localeCompare(right.date));
  if (!points.length) {
    throw new Error("FE Precision returned no usable fund prices");
  }

  return {
    sourceCurrency: points.at(-1).sourceCurrency,
    points,
  };
}

export function convertToEur(quote, rates) {
  let multiplier = 1;
  if (quote.sourceCurrency === "EUR") {
    multiplier = 1;
  } else if (quote.sourceCurrency === "USD") {
    if (!Number.isFinite(rates.usdPerEur) || rates.usdPerEur <= 0) {
      throw new Error("USD/EUR conversion is unavailable");
    }
    multiplier = 1 / rates.usdPerEur;
  } else if (quote.sourceCurrency === "GBP") {
    if (!Number.isFinite(rates.eurPerGbp) || rates.eurPerGbp <= 0) {
      throw new Error("GBP/EUR conversion is unavailable");
    }
    multiplier = rates.eurPerGbp;
  } else {
    throw new Error(`Unsupported source currency ${quote.sourceCurrency}`);
  }

  return Number((quote.sourcePrice * multiplier).toFixed(8));
}

export function quotesMateriallyChanged(previous, next) {
  if (!previous) {
    return true;
  }
  if (previous.status !== next.status || previous.targetCurrency !== next.targetCurrency) {
    return true;
  }
  const previousByKey = new Map((previous.quotes || []).map((quote) => [quote.instrumentKey, quote]));
  const nextByKey = new Map((next.quotes || []).map((quote) => [quote.instrumentKey, quote]));
  if (previousByKey.size !== nextByKey.size) {
    return true;
  }
  for (const [key, quote] of nextByKey) {
    const oldQuote = previousByKey.get(key);
    if (!oldQuote) {
      return true;
    }
    const fields = [
      "symbol",
      "fundCode",
      "provider",
      "price",
      "currency",
      "sourcePrice",
      "sourceCurrency",
      "exchange",
      "sourceUrl",
      "securityType",
      "instrumentType",
      "valuationType",
      "valuationDate",
      "stale",
    ];
    if (fields.some((field) => oldQuote[field] !== quote[field])) {
      return true;
    }
  }
  const previousErrors = (previous.errors || []).map((error) => error.instrumentKey).sort();
  const nextErrors = (next.errors || []).map((error) => error.instrumentKey).sort();
  return JSON.stringify(previousErrors) !== JSON.stringify(nextErrors);
}
