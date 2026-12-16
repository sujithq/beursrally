(function attachRuntimeMarketData(root, factory) {
  const api = factory(root);

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  root.RuntimeMarketData = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createRuntimeMarketData(root) {
  "use strict";

  const CATALOG_VERSION = 2;
  const MARKET_CACHE_VERSION = 2;
  const REQUEST_TIMEOUT_MS = 12_000;
  const MAX_RESPONSE_LENGTH = 2_000_000;
  const MAX_CANDIDATES = 20;
  const MAX_HISTORY_POINTS = 5_000;
  const PRICE_EPSILON = 1e-12;
  const PUBLISHED_QUOTE_MAX_AGE_MS = 72 * 60 * 60 * 1_000;
  const PUBLISHED_NAV_MAX_AGE_MS = 5 * 24 * 60 * 60 * 1_000;

  function cleanText(value, maximum = 240) {
    return String(value == null ? "" : value).trim().slice(0, maximum);
  }

  function normalizeIsin(value) {
    return cleanText(value, 40).toUpperCase().replace(/[\s-]+/g, "");
  }

  function normalizeTicker(value) {
    return cleanText(value, 40).toUpperCase().replace(/\s+/g, "");
  }

  function normalizeCurrency(value) {
    return cleanText(value, 8).toUpperCase();
  }

  function normalizeSecurityType(value) {
    const normalized = cleanText(value, 40).toLowerCase().replace(/[\s_-]+/g, "");
    if (["fund", "mutualfund", "mutualfunds", "nav"].includes(normalized)) {
      return "fund";
    }
    if (["etf", "exchangefund", "exchangetradedfund"].includes(normalized)) {
      return "etf";
    }
    if (["equity", "stock", "share", "shares"].includes(normalized)) {
      return "equity";
    }
    return "unknown";
  }

  function normalizeValuationType(value, securityType) {
    const normalized = cleanText(value, 40).toLowerCase();
    if (["nav", "fund-nav"].includes(normalized) ||
      normalizeSecurityType(securityType) === "fund") {
      return "nav";
    }
    return "market";
  }

  function canonicalDateTime(value, fallback = "") {
    if (value == null || value === "") {
      return fallback;
    }
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? fallback : date.toISOString();
  }

  function positiveNumber(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > PRICE_EPSILON ? number : null;
  }

  function publishedQuoteFreshness(raw, now = Date.now()) {
    const nowTime = new Date(now).getTime();
    const currentTime = Number.isFinite(nowTime) ? nowTime : Date.now();
    const asOf = canonicalDateTime(raw && raw.asOf, "");
    const fetchedAt = canonicalDateTime(
      raw && (raw.fetchedAt || raw.updatedAt || raw.checkedAt),
      "",
    );
    const asOfTime = asOf ? new Date(asOf).getTime() : Number.NaN;
    const fetchedTime = fetchedAt ? new Date(fetchedAt).getTime() : Number.NaN;
    const securityType = normalizeSecurityType(raw?.securityType || raw?.instrumentType);
    const valuationType = normalizeValuationType(raw?.valuationType, securityType);
    const maximumAge = valuationType === "nav"
      ? PUBLISHED_NAV_MAX_AGE_MS
      : PUBLISHED_QUOTE_MAX_AGE_MS;
    const maximumDays = valuationType === "nav" ? "5 days" : "72 hours";
    const valueLabel = valuationType === "nav" ? "fund NAV" : "market value";
    const snapshotLabel = valuationType === "nav" ? "NAV provider snapshot" : "provider snapshot";
    const reasons = [];
    if (raw && (raw.stale === true || raw.status === "stale")) {
      reasons.push("the provider marked the value stale");
    }
    if (!Number.isFinite(asOfTime)) {
      reasons.push(`the ${valueLabel} valuation date is unavailable`);
    } else if (currentTime - asOfTime > maximumAge) {
      reasons.push(`the ${valueLabel} is more than ${maximumDays} old`);
    }
    if (!Number.isFinite(fetchedTime)) {
      reasons.push("the last provider update is unavailable");
    } else if (currentTime - fetchedTime > maximumAge) {
      reasons.push(`the ${snapshotLabel} is more than ${maximumDays} old`);
    }
    return {
      stale: reasons.length > 0,
      reason: reasons.join("; "),
      securityType,
      valuationType,
      asOf: asOf || "",
      fetchedAt: fetchedAt || "",
      asOfAgeMs: Number.isFinite(asOfTime) ? Math.max(0, currentTime - asOfTime) : null,
      fetchedAgeMs: Number.isFinite(fetchedTime)
        ? Math.max(0, currentTime - fetchedTime)
        : null,
    };
  }

  function sanitizeEvidenceUrl(value) {
    const raw = cleanText(value, 500);
    if (!raw) {
      return "";
    }
    try {
      const url = new URL(raw);
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) {
        return "";
      }
      url.search = "";
      url.hash = "";
      return url.toString();
    } catch {
      return "";
    }
  }

  function canonicalInstrumentId(value) {
    const isin = normalizeIsin(value && value.isin);
    if (isin) {
      return `ISIN:${isin}`;
    }
    const ticker = normalizeTicker(value && (value.ticker || value.quoteSymbol));
    if (!ticker) {
      return "";
    }
    const exchange = cleanText(value && value.exchange, 40).toUpperCase();
    return `TICKER:${ticker}${exchange ? `@${exchange}` : ""}`;
  }

  function normalizeInstrumentId(value) {
    const raw = cleanText(value, 160).toUpperCase();
    if (/^ISIN:[A-Z0-9]{12}$/.test(raw)) {
      return raw;
    }
    return /^TICKER:[A-Z0-9._^=+-]+(?:@[A-Z0-9._-]+)?$/.test(raw)
      ? raw
      : "";
  }

  function normalizeInstrumentCandidate(raw, options = {}) {
    if (!raw || typeof raw !== "object") {
      return null;
    }
    const isin = normalizeIsin(raw.isin);
    const ticker = normalizeTicker(raw.ticker || raw.symbol);
    const quoteSymbol = normalizeTicker(raw.quoteSymbol || raw.symbol || ticker);
    const exchange = cleanText(raw.exchange || raw.exchangeCode, 40)
      .toUpperCase()
      .replace(/\s+/g, "");
    const market = cleanText(raw.market || raw.exchDisp || raw.exchangeName, 80);
    const company = cleanText(raw.company || raw.longName || raw.longname || raw.shortname, 160);
    const quoteCurrency = normalizeCurrency(
      raw.quoteCurrency || raw.marketCurrency || raw.sourceCurrency || raw.currency,
    );
    const securityType = normalizeSecurityType(
      raw.securityType || raw.instrumentType || raw.type,
    );
    const valuationType = normalizeValuationType(raw.valuationType, securityType);
    const instrumentId = cleanText(raw.instrumentId, 120) || canonicalInstrumentId({
      isin,
      ticker,
      exchange,
    });
    if (!instrumentId || (!isin && !ticker && !quoteSymbol)) {
      return null;
    }

    const candidate = {
      instrumentId,
      isin,
      ticker,
      quoteSymbol,
      exchange,
      market,
      company,
      quoteCurrency,
      securityType,
      instrumentType: securityType,
      valuationType,
      provider: cleanText(raw.provider || options.provider || "manual", 100),
      runtimeManaged: raw.runtimeManaged === true || options.runtimeManaged === true,
      confirmedByUser: raw.confirmedByUser === true,
      confidence: Math.max(
        0,
        Math.min(1, Number.isFinite(Number(raw.confidence)) ? Number(raw.confidence) : 0.5),
      ),
    };
    if (raw.sourceUrl) {
      candidate.sourceUrl = sanitizeEvidenceUrl(raw.sourceUrl);
    }
    if (securityType === "fund" && valuationType === "nav") {
      candidate.ticker = "";
      candidate.quoteSymbol = "";
      candidate.exchange = "";
      candidate.market = "Fund / NAV";
    }
    return candidate;
  }

  function normalizeCatalogEntry(raw, now = new Date().toISOString()) {
    const candidate = normalizeInstrumentCandidate(raw);
    if (!candidate) {
      return null;
    }
    const canonicalKey = canonicalInstrumentId(candidate) || candidate.instrumentId;
    candidate.instrumentId = canonicalKey;
    const status = ["resolved", "candidate", "ambiguous", "manual", "unresolved"].includes(raw.status)
      ? raw.status
      : raw.candidates?.length
        ? "ambiguous"
        : "resolved";
    const candidates = Array.isArray(raw.candidates)
      ? raw.candidates
        .slice(0, MAX_CANDIDATES)
        .map((item) => normalizeInstrumentCandidate(item, {
          provider: candidate.provider,
        }))
        .filter(Boolean)
      : [];
    const createdAt = canonicalDateTime(raw.createdAt, now);
    return {
      version: CATALOG_VERSION,
      key: canonicalKey,
      ...candidate,
      status,
      confidence: candidate.confidence,
      candidates,
      ambiguityReason: cleanText(raw.ambiguityReason || raw.error, 500),
      createdAt,
      updatedAt: canonicalDateTime(raw.updatedAt, now),
      resolvedAt: canonicalDateTime(raw.resolvedAt, ""),
      lookupCount: Number.isFinite(Number(raw.lookupCount))
        ? Math.max(0, Number(raw.lookupCount))
        : 0,
    };
  }

  function normalizeCatalog(entries) {
    const normalized = (Array.isArray(entries) ? entries : [])
      .map((entry) => normalizeCatalogEntry(entry))
      .filter(Boolean);
    return mergeCatalogEntries([], normalized);
  }

  function catalogEntriesMatch(left, right) {
    if (!left || !right) {
      return false;
    }
    if (left.key && right.key && left.key === right.key) {
      return true;
    }
    if (left.isin && right.isin && left.isin === right.isin) {
      return true;
    }
    return Boolean(
      left.ticker &&
      right.ticker &&
      left.ticker === right.ticker &&
      (!left.exchange || !right.exchange || left.exchange === right.exchange)
    );
  }

  function catalogEntryPriority(entry) {
    const provider = cleanText(entry?.provider, 100).toLowerCase();
    const providerScore = provider === "agent-reviewed"
      ? 50
      : provider === "manual"
        ? 45
        : provider === "transaction-metadata"
          ? 35
          : provider === "static-bootstrap" || provider === "static-catalog"
            ? 5
            : 30;
    const statusScore = entry?.status === "resolved"
      ? 10
      : entry?.status === "manual"
        ? 9
        : entry?.status === "candidate"
          ? 5
          : entry?.status === "ambiguous"
            ? 3
            : 0;
    const canonicalFundScore = entry?.securityType === "fund" &&
      entry?.valuationType === "nav" &&
      ["static-bootstrap", "static-catalog"].includes(provider)
      ? 150
      : 0;
    return providerScore + statusScore + canonicalFundScore +
      (entry?.confirmedByUser ? 100 : 0);
  }

  function mergeCatalogEntries(currentEntries, incomingEntries) {
    const entries = [];
    for (const raw of [
      ...(Array.isArray(currentEntries) ? currentEntries : []),
      ...(Array.isArray(incomingEntries) ? incomingEntries : []),
    ]) {
      const entry = normalizeCatalogEntry(raw);
      if (!entry) {
        continue;
      }
      const matchIndex = entries.findIndex((existing) => catalogEntriesMatch(existing, entry));
      if (matchIndex < 0) {
        entries.push(entry);
        continue;
      }
      const existing = entries[matchIndex];
      const existingUpdated = Date.parse(existing.updatedAt) || 0;
      const incomingUpdated = Date.parse(entry.updatedAt) || 0;
      const existingPriority = catalogEntryPriority(existing);
      const incomingPriority = catalogEntryPriority(entry);
      const preferred = incomingPriority > existingPriority ||
        (incomingPriority === existingPriority && incomingUpdated >= existingUpdated)
        ? entry
        : existing;
      const fallback = preferred === entry ? existing : entry;
      const merged = {
        ...fallback,
        ...preferred,
        createdAt: existing.createdAt || entry.createdAt,
        updatedAt: preferred.updatedAt || fallback.updatedAt,
        lookupCount: Math.max(existing.lookupCount || 0, entry.lookupCount || 0),
        candidates: preferred.candidates?.length
          ? preferred.candidates
          : fallback.candidates || [],
      };
      for (const field of [
        "isin",
        "ticker",
        "quoteSymbol",
        "exchange",
        "market",
        "company",
        "quoteCurrency",
        "securityType",
        "instrumentType",
        "valuationType",
        "sourceUrl",
      ]) {
        if (!merged[field] && fallback[field]) {
          merged[field] = fallback[field];
        }
      }
      if (
        normalizeSecurityType(merged.securityType) === "unknown" &&
        normalizeSecurityType(fallback.securityType) !== "unknown"
      ) {
        merged.securityType = fallback.securityType;
        merged.instrumentType = fallback.securityType;
      }
      if (
        normalizeValuationType(merged.valuationType, merged.securityType) !== "nav" &&
        normalizeValuationType(fallback.valuationType, fallback.securityType) === "nav"
      ) {
        merged.valuationType = "nav";
      }
      if (normalizeSecurityType(merged.securityType) === "fund") {
        merged.instrumentType = "fund";
        merged.valuationType = "nav";
        merged.ticker = "";
        merged.quoteSymbol = "";
        merged.exchange = "";
        merged.market = "Fund / NAV";
      }
      const canonicalKey = canonicalInstrumentId(merged);
      if (canonicalKey) {
        merged.key = canonicalKey;
        merged.instrumentId = canonicalKey;
      }
      entries[matchIndex] = merged;
    }
    return entries.sort((left, right) => left.key.localeCompare(right.key));
  }

  function resolveFromCatalog(entries, candidate) {
    const requested = normalizeInstrumentCandidate(candidate) || {
      isin: normalizeIsin(candidate && candidate.isin),
      ticker: normalizeTicker(candidate && candidate.ticker),
      exchange: cleanText(candidate && candidate.exchange, 40).toUpperCase(),
    };
    const catalog = normalizeCatalog(entries);
    const isinMatches = requested.isin
      ? catalog.filter((entry) => entry.isin === requested.isin)
      : [];
    const tickerMatches = requested.ticker
      ? catalog.filter((entry) => (
        entry.ticker === requested.ticker &&
        (!requested.exchange || !entry.exchange || entry.exchange === requested.exchange)
      ))
      : [];
    const matches = isinMatches.length ? isinMatches : tickerMatches;
    if (matches.length === 1) {
      const entry = matches[0];
      if (entry.status === "ambiguous") {
        return { status: "ambiguous", entry, candidates: entry.candidates || [] };
      }
      if (entry.status === "candidate") {
        return { status: "candidate", entry, candidates: entry.candidates || [entry] };
      }
      return { status: entry.status === "unresolved" ? "unresolved" : "resolved", entry };
    }
    if (matches.length > 1) {
      return {
        status: "ambiguous",
        entry: normalizeCatalogEntry({
          key: canonicalInstrumentId(requested),
          ...requested,
          status: "ambiguous",
          candidates: matches,
          ambiguityReason: `Multiple local markets match ${requested.ticker}.`,
        }),
        candidates: matches,
      };
    }
    return { status: "unresolved", entry: null, candidates: [] };
  }

  function mappingFromTransaction(transaction, options = {}) {
    const source = cleanText(options.source || "manual", 100);
    const status = options.status || (options.confirmed === false ? "unresolved" : "manual");
    return normalizeCatalogEntry({
      key: canonicalInstrumentId(transaction),
      instrumentId: canonicalInstrumentId(transaction),
      isin: transaction.isin,
      ticker: transaction.ticker,
      quoteSymbol: transaction.quoteSymbol || transaction.ticker,
      company: transaction.company,
      exchange: transaction.exchange,
      market: transaction.market || transaction.exchange,
      quoteCurrency: transaction.currency,
      securityType: transaction.securityType || transaction.instrumentType,
      instrumentType: transaction.securityType || transaction.instrumentType,
      valuationType: transaction.valuationType ||
        (normalizeSecurityType(
          transaction.securityType || transaction.instrumentType,
        ) === "fund" ? "nav" : "market"),
      provider: source,
      runtimeManaged: source !== "static-bootstrap",
      status,
      confidence: status === "resolved" ? Number(options.confidence ?? 1) : 1,
      createdAt: options.createdAt,
      updatedAt: options.updatedAt,
      resolvedAt: status === "unresolved" ? "" : options.resolvedAt,
    });
  }

  function seedCatalogFromStatic(quotesPayload, historyPayload, sourceConfig) {
    const sources = Array.isArray(sourceConfig?.sources) ? sourceConfig.sources : [];
    const byInstrument = new Map(
      sources.map((source) => [source.instrumentKey, source]),
    );
    const entries = [];
    const quoteRows = Array.isArray(quotesPayload)
      ? quotesPayload
      : Array.isArray(quotesPayload?.quotes)
        ? quotesPayload.quotes
        : [];

    for (const quote of quoteRows) {
      const instrumentKey = cleanText(quote.instrumentKey, 160);
      const source = byInstrument.get(instrumentKey);
      const isin = instrumentKey.startsWith("ISIN:")
        ? normalizeIsin(instrumentKey.slice(5).split("::")[0])
        : normalizeIsin(quote.isin);
      const ticker = normalizeTicker(source?.symbol || quote.symbol);
      const securityType = normalizeSecurityType(
        source?.securityType || quote.securityType || quote.instrumentType,
      );
      const valuationType = normalizeValuationType(
        source?.valuationType || quote.valuationType,
        securityType,
      );
      const isFund = securityType === "fund" || valuationType === "nav";
      entries.push(normalizeCatalogEntry({
        key: canonicalInstrumentId({ isin, ticker, exchange: quote.exchange }),
        instrumentId: canonicalInstrumentId({ isin, ticker, exchange: quote.exchange }),
        isin,
        ticker: isFund ? "" : ticker,
        quoteSymbol: isFund ? "" : ticker,
        exchange: isFund ? "" : quote.exchange,
        market: isFund ? "Fund / NAV" : quote.exchange,
        company: quote.name || source?.name,
        quoteCurrency: quote.sourceCurrency || source?.sourceCurrency || quote.currency,
        securityType,
        instrumentType: securityType,
        valuationType,
        provider: "static-bootstrap",
        status: "resolved",
        confidence: 0.8,
        resolvedAt: quote.fetchedAt || quote.updatedAt,
        createdAt: quote.fetchedAt || quote.updatedAt,
        updatedAt: quote.fetchedAt || quote.updatedAt,
      }));
    }

    const series = historyPayload?.series && typeof historyPayload.series === "object"
      ? historyPayload.series
      : {};
    for (const [instrumentKey, row] of Object.entries(series)) {
      if (instrumentKey.startsWith("FX:")) {
        continue;
      }
      const source = byInstrument.get(instrumentKey);
      const isin = instrumentKey.startsWith("ISIN:")
        ? normalizeIsin(instrumentKey.slice(5).split("::")[0])
        : normalizeIsin(row.isin);
      const ticker = normalizeTicker(source?.symbol || row.symbol);
      const securityType = normalizeSecurityType(
        source?.securityType || row.securityType || row.instrumentType,
      );
      const valuationType = normalizeValuationType(
        source?.valuationType || row.valuationType,
        securityType,
      );
      const isFund = securityType === "fund" || valuationType === "nav";
      entries.push(normalizeCatalogEntry({
        key: canonicalInstrumentId({ isin, ticker, exchange: source?.exchange }),
        instrumentId: canonicalInstrumentId({ isin, ticker, exchange: source?.exchange }),
        isin,
        ticker: isFund ? "" : ticker,
        quoteSymbol: isFund ? "" : ticker,
        exchange: isFund ? "" : source?.exchange || "",
        market: isFund ? "Fund / NAV" : source?.exchange || "",
        company: row.name || source?.name,
        quoteCurrency: row.sourceCurrency || source?.sourceCurrency || row.currency,
        securityType,
        instrumentType: securityType,
        valuationType,
        provider: "static-bootstrap",
        status: "resolved",
        confidence: 0.8,
        resolvedAt: historyPayload.generatedAt,
        createdAt: historyPayload.generatedAt,
        updatedAt: historyPayload.generatedAt,
      }));
    }

    return mergeCatalogEntries([], entries.filter(Boolean));
  }

  function normalizeRuntimeQuote(raw, instrumentId, now = new Date().toISOString()) {
    const quote = raw?.quote && typeof raw.quote === "object" ? raw.quote : raw;
    const price = positiveNumber(quote?.price);
    const currency = normalizeCurrency(quote?.currency);
    if (!price || currency !== "EUR") {
      return null;
    }

    return {
      version: MARKET_CACHE_VERSION,
      instrumentId: normalizeInstrumentId(instrumentId || quote.instrumentId),
      price,
      currency,
      sourcePrice: positiveNumber(quote.sourcePrice),
      sourceCurrency: normalizeCurrency(quote.sourceCurrency),
      asOf: canonicalDateTime(quote.asOf, now),
      provider: cleanText(quote.provider || raw?.provider || "runtime-endpoint", 120),
      status: quote.status === "stale" ? "stale" : "ready",
      error: cleanText(quote.error, 500),
      sourceUrl: sanitizeEvidenceUrl(quote.sourceUrl),
      securityType: normalizeSecurityType(quote.securityType || quote.instrumentType),
      instrumentType: normalizeSecurityType(quote.securityType || quote.instrumentType),
      valuationType: normalizeValuationType(
        quote.valuationType,
        quote.securityType || quote.instrumentType,
      ),
      valuationDate: /^\d{4}-\d{2}-\d{2}$/.test(cleanText(quote.valuationDate, 10))
        ? quote.valuationDate
        : canonicalDateTime(quote.asOf, now).slice(0, 10),
      updatedAt: canonicalDateTime(quote.updatedAt || raw?.updatedAt, now),
    };
  }

  function normalizeBackupQuote(raw, now = new Date().toISOString()) {
    const price = positiveNumber(raw?.price);
    const currency = normalizeCurrency(raw?.currency);
    const rawKey = cleanText(raw?.key, 160);
    const keyInstrument = normalizeInstrumentId(rawKey.split("::")[0]);
    const instrumentId = normalizeInstrumentId(raw?.instrumentId) ||
      keyInstrument ||
      canonicalInstrumentId({
        isin: raw?.isin,
        ticker: raw?.ticker,
        exchange: raw?.exchange,
      });
    const key = rawKey.includes("::") && keyInstrument
      ? rawKey
      : `${instrumentId}::${currency}`;
    if (!price || !instrumentId || !/^[A-Z]{3}$/.test(currency) || !key) {
      return null;
    }
    const securityType = normalizeSecurityType(raw?.securityType || raw?.instrumentType);
    const valuationType = normalizeValuationType(raw?.valuationType, securityType);
    const asOf = canonicalDateTime(raw?.asOf, "");
    return {
      key,
      instrumentId,
      company: cleanText(raw?.company, 160),
      ticker: securityType === "fund" ? "" : normalizeTicker(raw?.ticker),
      isin: normalizeIsin(raw?.isin),
      exchange: securityType === "fund"
        ? ""
        : cleanText(raw?.exchange, 40).toUpperCase(),
      currency,
      price,
      source: raw?.source === "example" ? "example" : "user",
      provider: cleanText(raw?.provider || "Manual local valuation", 120),
      securityType,
      instrumentType: securityType,
      valuationType,
      valuationDate: /^\d{4}-\d{2}-\d{2}$/.test(cleanText(raw?.valuationDate, 10))
        ? raw.valuationDate
        : asOf.slice(0, 10),
      asOf,
      updatedAt: canonicalDateTime(raw?.updatedAt, now),
    };
  }

  function normalizeRuntimeHistory(raw, instrumentId, now = new Date().toISOString()) {
    const history = raw?.history && typeof raw.history === "object" ? raw.history : raw;
    const points = (Array.isArray(history?.points) ? history.points : [])
      .slice(-MAX_HISTORY_POINTS)
      .map((point) => {
        const date = cleanText(point.date, 10);
        const price = positiveNumber(point.price);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !price) {
          return null;
        }
        return {
          date,
          price,
          sourcePrice: positiveNumber(point.sourcePrice),
          sourceCurrency: normalizeCurrency(point.sourceCurrency),
        };
      })
      .filter(Boolean)
      .sort((left, right) => left.date.localeCompare(right.date));
    if (!points.length) {
      return null;
    }
    return {
      version: MARKET_CACHE_VERSION,
      instrumentId: normalizeInstrumentId(instrumentId || history.instrumentId),
      points,
      provider: cleanText(history.provider || raw?.provider || "runtime-endpoint", 120),
      sourceCurrency: normalizeCurrency(history.sourceCurrency),
      status: history.status === "stale" ? "stale" : "ready",
      error: cleanText(history.error, 500),
      sourceUrl: sanitizeEvidenceUrl(history.sourceUrl),
      securityType: normalizeSecurityType(history.securityType || history.instrumentType),
      instrumentType: normalizeSecurityType(history.securityType || history.instrumentType),
      valuationType: normalizeValuationType(
        history.valuationType,
        history.securityType || history.instrumentType,
      ),
      generatedAt: canonicalDateTime(history.generatedAt || raw?.generatedAt, now),
      updatedAt: canonicalDateTime(history.updatedAt || raw?.updatedAt, now),
    };
  }

  function normalizeMarketCacheEntry(raw, now = new Date().toISOString()) {
    const instrumentId = normalizeInstrumentId(raw?.instrumentId || raw?.key);
    if (!instrumentId) {
      return null;
    }
    let quote = normalizeRuntimeQuote(raw?.quote, instrumentId, now);
    let history = normalizeRuntimeHistory(raw?.history, instrumentId, now);
    if (!quote && !history && !raw?.error) {
      return null;
    }
    if (raw?.status === "unavailable") {
      quote = quote ? { ...quote, status: "stale", error: cleanText(raw.error, 500) } : null;
      history = history
        ? { ...history, status: "stale", error: cleanText(raw.error, 500) }
        : null;
    }
    return {
      version: MARKET_CACHE_VERSION,
      key: instrumentId,
      instrumentId,
      quote,
      history,
      provider: cleanText(raw?.provider || quote?.provider || history?.provider, 120),
      status: raw?.status === "unavailable" ? "unavailable" : "ready",
      error: cleanText(raw?.error, 500),
      checkedAt: canonicalDateTime(raw?.checkedAt, now),
      updatedAt: canonicalDateTime(raw?.updatedAt, now),
    };
  }

  function mergeMarketCache(currentCache, incomingEntries) {
    const output = { ...(currentCache && typeof currentCache === "object" ? currentCache : {}) };
    for (const raw of Array.isArray(incomingEntries) ? incomingEntries : []) {
      const incoming = normalizeMarketCacheEntry(raw);
      if (!incoming) {
        continue;
      }
      const previous = normalizeMarketCacheEntry(output[incoming.instrumentId]);
      if (!previous) {
        output[incoming.instrumentId] = incoming;
        continue;
      }
      const chooseQuote = Date.parse(incoming.quote?.updatedAt || 0) >=
        Date.parse(previous.quote?.updatedAt || 0);
      const chooseHistory = Date.parse(incoming.history?.updatedAt || 0) >=
        Date.parse(previous.history?.updatedAt || 0);
      let quote = chooseQuote && incoming.quote ? incoming.quote : previous.quote;
      let history = chooseHistory && incoming.history ? incoming.history : previous.history;
      if (incoming.status === "unavailable") {
        quote = quote ? { ...quote, status: "stale", error: incoming.error } : null;
        history = history ? { ...history, status: "stale", error: incoming.error } : null;
      }
      output[incoming.instrumentId] = {
        ...previous,
        ...incoming,
        quote,
        history,
        status: incoming.status === "unavailable" && !incoming.quote && !incoming.history
          ? "unavailable"
          : "ready",
        updatedAt: incoming.updatedAt,
      };
    }
    return output;
  }

  function cacheQuotes(cache) {
    const quotes = {};
    for (const entry of Object.values(cache || {})) {
      const normalized = normalizeMarketCacheEntry(entry);
      if (normalized?.quote) {
        quotes[normalized.instrumentId] = normalized.quote;
      }
    }
    return quotes;
  }

  function cacheHistories(cache) {
    const histories = {};
    for (const entry of Object.values(cache || {})) {
      const normalized = normalizeMarketCacheEntry(entry);
      if (normalized?.history) {
        histories[normalized.instrumentId] = normalized.history;
      }
    }
    return histories;
  }

  function effectiveQuotes(automaticQuotes, manualQuotes) {
    const effective = {
      ...(automaticQuotes && typeof automaticQuotes === "object" ? automaticQuotes : {}),
    };
    for (const [key, quote] of Object.entries(
      manualQuotes && typeof manualQuotes === "object" ? manualQuotes : {},
    )) {
      if (!effective[key] || quote?.source === "user") {
        effective[key] = quote;
      }
    }
    return effective;
  }

  function markMarketCacheFailure(cache, instrumentId, error, provider, checkedAt) {
    const output = { ...(cache && typeof cache === "object" ? cache : {}) };
    const previous = output[instrumentId] ? normalizeMarketCacheEntry(output[instrumentId]) : null;
    output[instrumentId] = {
      version: MARKET_CACHE_VERSION,
      key: instrumentId,
      instrumentId,
      quote: previous?.quote
        ? { ...previous.quote, status: "stale", error: cleanText(error, 500) }
        : null,
      history: previous?.history
        ? { ...previous.history, status: "stale", error: cleanText(error, 500) }
        : null,
      provider: cleanText(provider || previous?.provider || "runtime-endpoint", 120),
      status: "unavailable",
      error: cleanText(error, 500),
      checkedAt: canonicalDateTime(checkedAt, new Date().toISOString()),
      updatedAt: new Date().toISOString(),
    };
    return output;
  }

  function validateEndpointUrl(value) {
    const raw = cleanText(value, 2_000);
    if (!raw) {
      return { valid: true, url: "" };
    }
    let url;
    try {
      url = new URL(raw);
    } catch {
      return { valid: false, error: "Enter a complete resolver endpoint URL." };
    }
    const localHttp = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
    if (url.protocol !== "https:" && !(url.protocol === "http:" && localHttp)) {
      return { valid: false, error: "Use HTTPS; HTTP is allowed only for localhost development." };
    }
    if (url.username || url.password || url.hash) {
      return {
        valid: false,
        error: "Resolver URLs cannot contain credentials, tokens, or fragments.",
      };
    }
    const secretQuery = [...url.searchParams.keys()].some((key) => (
      /token|secret|key|auth|signature|sig|apikey|api_key/i.test(key)
    ));
    if (secretQuery) {
      return { valid: false, error: "Do not store API secrets or tokens in the endpoint URL." };
    }
    return { valid: true, url: url.toString() };
  }

  function resolverRequest(operation, instrument, extra = {}) {
    const normalized = normalizeInstrumentCandidate(instrument) || {};
    const requestedInstrument = {
      instrumentId: normalized.instrumentId || "",
      isin: normalized.isin || "",
      ticker: normalized.ticker || "",
      quoteSymbol: normalized.quoteSymbol || "",
      exchange: normalized.exchange || "",
      market: normalized.market || "",
      quoteCurrency: normalized.quoteCurrency || "",
      securityType: normalized.securityType || "unknown",
      instrumentType: normalized.securityType || "unknown",
      valuationType: normalized.valuationType || "market",
    };
    if (operation === "resolve") {
      requestedInstrument.company = normalized.company || "";
    }
    return {
      version: 1,
      operation,
      instrument: requestedInstrument,
      ...extra,
    };
  }

  function parseResolverPayload(operation, payload, requestedInstrumentId = "") {
    if (!payload || typeof payload !== "object") {
      throw new Error("The resolver endpoint returned an invalid response.");
    }
    if (operation === "resolve") {
      const candidates = Array.isArray(payload.candidates)
        ? payload.candidates
        : payload.instrument
          ? [payload.instrument]
          : [];
      return {
        operation,
        candidates: candidates
          .slice(0, MAX_CANDIDATES)
          .map((candidate) => normalizeInstrumentCandidate(candidate, {
            provider: payload.provider || "runtime-endpoint",
          }))
          .filter(Boolean),
        provider: cleanText(payload.provider || "runtime-endpoint", 120),
        message: cleanText(payload.message, 500),
      };
    }
    if (operation === "quote") {
      const quote = normalizeRuntimeQuote(
        payload,
        payload.instrumentId || requestedInstrumentId,
      );
      if (!quote) {
        throw new Error("The resolver endpoint returned no usable quote.");
      }
      return { operation, quote };
    }
    if (operation === "history") {
      const history = normalizeRuntimeHistory(
        payload,
        payload.instrumentId || requestedInstrumentId,
      );
      if (!history) {
        throw new Error("The resolver endpoint returned no usable history.");
      }
      return { operation, history };
    }
    throw new Error(`Unsupported runtime provider operation: ${operation}`);
  }

  async function requestEndpoint(endpoint, operation, instrument, extra = {}, options = {}) {
    const validated = validateEndpointUrl(endpoint);
    if (!validated.valid || !validated.url) {
      throw new Error(validated.error || "Configure a resolver endpoint first.");
    }
    const fetchImpl = options.fetchImpl || root.fetch;
    if (typeof fetchImpl !== "function") {
      throw new Error("This browser cannot call a runtime market endpoint.");
    }
    const controller = options.controller || new AbortController();
    const timeout = root.setTimeout
      ? root.setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS)
      : null;
    try {
      const response = await fetchImpl(validated.url, {
        method: "POST",
        mode: "cors",
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: controller.signal,
        headers: {
          "Accept": "application/json",
          "Content-Type": "application/json",
        },
        body: JSON.stringify(resolverRequest(operation, instrument, extra)),
      });
      if (!response.ok) {
        throw new Error(`Runtime market endpoint returned HTTP ${response.status}.`);
      }
      const text = await response.text();
      if (text.length > MAX_RESPONSE_LENGTH) {
        throw new Error("Runtime market endpoint response is too large.");
      }
      const payload = JSON.parse(text);
      return parseResolverPayload(
        operation,
        payload,
        canonicalInstrumentId(instrument),
      );
    } finally {
      if (timeout != null) {
        root.clearTimeout(timeout);
      }
    }
  }

  function buildUnresolvedRequest(input, options = {}) {
    const mapping = normalizeInstrumentCandidate(input || {});
    const candidates = Array.isArray(input?.candidates)
      ? input.candidates
        .slice(0, MAX_CANDIDATES)
        .map((candidate) => normalizeInstrumentCandidate(candidate))
        .filter(Boolean)
        .map((candidate) => ({
          isin: candidate.isin,
          ticker: candidate.ticker,
          company: candidate.company,
          exchange: candidate.exchange,
          market: candidate.market,
          quoteCurrency: candidate.quoteCurrency,
          securityType: candidate.securityType,
          instrumentType: candidate.securityType,
          valuationType: candidate.valuationType,
          confidence: candidate.confidence,
          provider: candidate.provider,
          sourceUrl: sanitizeEvidenceUrl(candidate.sourceUrl),
        }))
      : [];
    return {
      format: "keystone-unresolved-instrument",
      version: 1,
      requestedAt: canonicalDateTime(options.requestedAt, new Date().toISOString()),
      instrument: {
        isin: mapping?.isin || normalizeIsin(input?.isin),
        ticker: mapping?.ticker || normalizeTicker(input?.ticker),
        company: mapping?.company || cleanText(input?.company, 160),
        exchange: mapping?.exchange || cleanText(input?.exchange, 40),
        market: mapping?.market || cleanText(input?.market, 80),
        quoteCurrency: mapping?.quoteCurrency || normalizeCurrency(input?.quoteCurrency),
        securityType: mapping?.securityType || normalizeSecurityType(input?.securityType),
        instrumentType: mapping?.securityType ||
          normalizeSecurityType(input?.securityType || input?.instrumentType),
        valuationType: mapping?.valuationType ||
          normalizeValuationType(
            input?.valuationType,
            input?.securityType || input?.instrumentType,
          ),
        candidates,
      },
      reason: cleanText(input?.reason, 1_000),
      provider: {
        endpointConfigured: Boolean(options.endpointConfigured),
        source: cleanText(options.source, 120),
        error: cleanText(options.error, 1_000),
      },
      privacy: "Identifiers and resolver metadata only.",
    };
  }

  return Object.freeze({
    CATALOG_VERSION,
    MARKET_CACHE_VERSION,
    REQUEST_TIMEOUT_MS,
    MAX_RESPONSE_LENGTH,
    PUBLISHED_QUOTE_MAX_AGE_MS,
    PUBLISHED_NAV_MAX_AGE_MS,
    cleanText,
    normalizeIsin,
    normalizeTicker,
    normalizeCurrency,
    normalizeSecurityType,
    normalizeValuationType,
    normalizeInstrumentId,
    canonicalInstrumentId,
    normalizeInstrumentCandidate,
    normalizeCatalogEntry,
    normalizeCatalog,
    mergeCatalogEntries,
    resolveFromCatalog,
    mappingFromTransaction,
    seedCatalogFromStatic,
    normalizeRuntimeQuote,
    normalizeBackupQuote,
    normalizeRuntimeHistory,
    normalizeMarketCacheEntry,
    mergeMarketCache,
    markMarketCacheFailure,
    cacheQuotes,
    cacheHistories,
    effectiveQuotes,
    publishedQuoteFreshness,
    validateEndpointUrl,
    sanitizeEvidenceUrl,
    resolverRequest,
    parseResolverPayload,
    requestEndpoint,
    buildUnresolvedRequest,
  });
});
