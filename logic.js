(function attachPortfolioLogic(root, factory) {
  const api = factory();

  if (typeof module === "object" && module.exports) {
    module.exports = api;
  }

  root.PortfolioLogic = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function createPortfolioLogic() {
  "use strict";

  const EPSILON = 1e-9;
  const NEAR_DUPLICATE_WINDOW_MS = 24 * 60 * 60 * 1000;
  const INSTRUMENT_CATALOG = [
    {
      isin: "US1912161007",
      ticker: "KO",
      company: "The Coca-Cola Company",
      marketCurrency: "USD",
      quoteSymbol: "KO",
      securityType: "equity",
      valuationType: "market",
    },
    {
      isin: "IE00B23S7K36",
      ticker: "",
      company: "BNY Mellon Brazil Equity Fund EUR A Acc",
      exchange: "",
      market: "Fund / NAV",
      marketCurrency: "EUR",
      quoteSymbol: "",
      securityType: "fund",
      valuationType: "nav",
    },
  ];

  function cleanText(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function normalizeCurrency(value) {
    return cleanText(value).toUpperCase();
  }

  function normalizeIsin(value) {
    return cleanText(value).toUpperCase().replace(/[\s-]+/g, "");
  }

  function normalizeTicker(value) {
    return cleanText(value).toUpperCase().replace(/\s+/g, "");
  }

  function normalizeExchange(value) {
    return cleanText(value).toUpperCase().replace(/\s+/g, "");
  }

  function normalizeSecurityType(value) {
    const normalized = cleanText(value).toLowerCase().replace(/[\s_-]+/g, "");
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
    const normalized = cleanText(value).toLowerCase();
    return ["nav", "fund-nav"].includes(normalized) ||
      normalizeSecurityType(securityType) === "fund"
      ? "nav"
      : "market";
  }

  function resolveInstrument(candidate) {
    const isin = normalizeIsin(candidate && candidate.isin);
    const ticker = normalizeTicker(candidate && candidate.ticker);
    const byIsin = INSTRUMENT_CATALOG.find((instrument) => instrument.isin === isin) || null;
    const byTicker = ticker
      ? INSTRUMENT_CATALOG.find((instrument) => instrument.ticker === ticker) || null
      : null;
    const instrument = byIsin || byTicker;
    if (!instrument) {
      return null;
    }
    return {
      ...instrument,
      conflict: Boolean(byIsin && byTicker && byIsin.isin !== byTicker.isin),
      matchedBy: byIsin ? "isin" : "ticker",
    };
  }

  function normalizeInstrumentMetadata(transaction) {
    const resolved = resolveInstrument(transaction);
    if (!resolved || resolved.conflict) {
      return { ...transaction };
    }
    return {
      ...transaction,
      company: resolved.company,
      ticker: resolved.ticker,
      isin: resolved.isin,
      currency: resolved.marketCurrency,
      exchange: resolved.exchange || "",
      market: resolved.market || "",
      quoteSymbol: resolved.quoteSymbol || "",
      securityType: resolved.securityType,
      valuationType: resolved.valuationType,
    };
  }

  function settlementCurrency(transaction) {
    return normalizeCurrency(transaction && transaction.settlementCurrency) || "EUR";
  }

  function feesCurrency(transaction) {
    return normalizeCurrency(transaction && transaction.feesCurrency) || "EUR";
  }

  function instrumentIdentifier(transaction) {
    const isin = normalizeIsin(transaction && transaction.isin);
    if (isin) {
      return `ISIN:${isin}`;
    }

    const ticker = normalizeTicker(transaction && transaction.ticker);
    const exchange = normalizeExchange(transaction && transaction.exchange);
    return ticker ? `TICKER:${ticker}${exchange ? `@${exchange}` : ""}` : "";
  }

  function holdingKey(transaction) {
    return `${instrumentIdentifier(transaction)}::${settlementCurrency(transaction)}`;
  }

  function canonicalDatetime(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "";
    }
    return date.toISOString();
  }

  function numberValue(value) {
    const number = Number(value);
    return Number.isFinite(number) ? number : Number.NaN;
  }

  function normalizeDecimal(value) {
    let raw = cleanText(value == null ? "" : String(value));
    if (!raw) {
      return "";
    }

    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw)) {
      let negative = false;
      if (raw[0] === "-" || raw[0] === "+") {
        negative = raw[0] === "-";
        raw = raw.slice(1);
      }

      let [whole = "0", fraction = ""] = raw.split(".");
      whole = whole.replace(/^0+(?=\d)/, "") || "0";
      fraction = fraction.replace(/0+$/, "");
      const normalized = fraction ? `${whole}.${fraction}` : whole;
      return negative && Number(normalized) !== 0 ? `-${normalized}` : normalized;
    }

    const numeric = numberValue(value);
    if (!Number.isFinite(numeric)) {
      return "";
    }
    return normalizeDecimal(numeric.toFixed(12));
  }

  function transactionFingerprint(transaction) {
    return JSON.stringify([
      instrumentIdentifier(transaction),
      canonicalDatetime(transaction.executedAt),
      cleanText(transaction.side).toLowerCase(),
      normalizeDecimal(transaction.quantity),
      normalizeDecimal(transaction.unitPrice),
      normalizeDecimal(transaction.fees),
      normalizeCurrency(transaction.currency),
      feesCurrency(transaction),
      settlementCurrency(transaction),
    ]);
  }

  function transactionTotal(transaction) {
    const quantity = numberValue(transaction.quantity);
    const unitPrice = numberValue(transaction.unitPrice);
    const fees = numberValue(transaction.fees);
    const gross = quantity * unitPrice;
    const isSell = cleanText(transaction.side).toLowerCase() === "sell";
    return {
      gross,
      fees,
      cash: isSell ? gross - fees : gross + fees,
    };
  }

  function findExactDuplicates(candidate, records, excludeId) {
    const candidateFingerprint = transactionFingerprint(candidate);
    return records.filter((record) => (
      record.id !== excludeId &&
      transactionFingerprint(record) === candidateFingerprint
    ));
  }

  function relativeDifference(left, right) {
    const a = Math.abs(Number(left));
    const b = Math.abs(Number(right));
    if (a <= EPSILON && b <= EPSILON) {
      return 0;
    }
    return Math.abs(a - b) / Math.max(a, b);
  }

  function sameInstrument(left, right) {
    const leftKey = instrumentIdentifier(left);
    const rightKey = instrumentIdentifier(right);
    if (leftKey && leftKey === rightKey) {
      return true;
    }

    const leftIsin = normalizeIsin(left.isin);
    const rightIsin = normalizeIsin(right.isin);
    if (leftIsin && rightIsin && leftIsin === rightIsin) {
      return true;
    }

    const leftTicker = normalizeTicker(left.ticker);
    const rightTicker = normalizeTicker(right.ticker);
    const leftExchange = normalizeExchange(left.exchange);
    const rightExchange = normalizeExchange(right.exchange);
    return Boolean(
      leftTicker &&
      rightTicker &&
      leftTicker === rightTicker &&
      (!leftExchange || !rightExchange || leftExchange === rightExchange)
    );
  }

  function normalizedCompanyName(value) {
    return cleanText(value)
      .toLocaleLowerCase()
      .replace(/\b(ucits|etf|usd|eur|gbp|acc|accumulation|dis|distribution|ord|ordinary|shs|shares|plc|inc|corp|co|nv|sa)\b/g, " ")
      .replace(/[^a-z0-9]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
  }

  function editDistance(left, right) {
    const previous = Array.from({ length: right.length + 1 }, (_, index) => index);
    for (let leftIndex = 1; leftIndex <= left.length; leftIndex += 1) {
      previous[0] = leftIndex;
      let diagonal = leftIndex - 1;
      for (let rightIndex = 1; rightIndex <= right.length; rightIndex += 1) {
        const saved = previous[rightIndex];
        previous[rightIndex] = Math.min(
          previous[rightIndex] + 1,
          previous[rightIndex - 1] + 1,
          diagonal + (left[leftIndex - 1] === right[rightIndex - 1] ? 0 : 1),
        );
        diagonal = saved;
      }
    }
    return previous[right.length];
  }

  function companiesLikelySame(left, right) {
    const a = normalizedCompanyName(left);
    const b = normalizedCompanyName(right);
    if (!a || !b || a === b) {
      return true;
    }
    const aTokens = new Set(a.split(" ").filter((token) => token.length > 2));
    const bTokens = new Set(b.split(" ").filter((token) => token.length > 2));
    if ([...aTokens].some((token) => bTokens.has(token))) {
      return true;
    }
    const allowedDistance = Math.max(1, Math.floor(Math.max(a.length, b.length) * 0.15));
    return editDistance(a, b) <= allowedDistance;
  }

  function findIdentifierConflicts(candidate, records, excludeId) {
    const candidateIsin = normalizeIsin(candidate && candidate.isin);
    if (!candidateIsin) {
      return [];
    }
    return records.filter((record) => (
      record.id !== excludeId &&
      normalizeIsin(record.isin) === candidateIsin &&
      !companiesLikelySame(candidate.company, record.company)
    ));
  }

  function isLikelyNearDuplicate(candidate, record) {
    if (transactionFingerprint(candidate) === transactionFingerprint(record)) {
      return false;
    }
    if (!sameInstrument(candidate, record)) {
      return false;
    }
    if (cleanText(candidate.side).toLowerCase() !== cleanText(record.side).toLowerCase()) {
      return false;
    }
    if (normalizeCurrency(candidate.currency) !== normalizeCurrency(record.currency)) {
      return false;
    }

    const candidateTime = new Date(candidate.executedAt).getTime();
    const recordTime = new Date(record.executedAt).getTime();
    if (!Number.isFinite(candidateTime) || !Number.isFinite(recordTime)) {
      return false;
    }
    if (Math.abs(candidateTime - recordTime) > NEAR_DUPLICATE_WINDOW_MS) {
      return false;
    }

    const quantityIsClose = relativeDifference(candidate.quantity, record.quantity) <= 0.02;
    const priceIsClose = relativeDifference(candidate.unitPrice, record.unitPrice) <= 0.05;
    const cashIsClose = relativeDifference(
      transactionTotal(candidate).cash,
      transactionTotal(record).cash,
    ) <= 0.05;

    return (quantityIsClose && priceIsClose) || cashIsClose;
  }

  function findNearDuplicates(candidate, records, excludeId) {
    const exactFingerprints = new Set(
      findExactDuplicates(candidate, records, excludeId).map(transactionFingerprint),
    );

    return records.filter((record) => {
      if (record.id === excludeId) {
        return false;
      }
      const fingerprint = transactionFingerprint(record);
      return !exactFingerprints.has(fingerprint) && isLikelyNearDuplicate(candidate, record);
    });
  }

  function validateTransaction(transaction, options = {}) {
    const errors = {};
    const warnings = {};
    const resolved = resolveInstrument(transaction);
    const company = resolved && !resolved.conflict
      ? resolved.company
      : cleanText(transaction.company);
    const isin = resolved && !resolved.conflict
      ? resolved.isin
      : normalizeIsin(transaction.isin);
    const ticker = resolved && !resolved.conflict
      ? resolved.ticker
      : normalizeTicker(transaction.ticker);
    const date = canonicalDatetime(transaction.executedAt);
    const side = cleanText(transaction.side).toLowerCase();
    const status = cleanText(transaction.status).toLowerCase();
    const feeCurrency = feesCurrency(transaction);
    const settlement = settlementCurrency(transaction);
    const quantity = numberValue(transaction.quantity);
    const unitPrice = numberValue(transaction.unitPrice);
    const fees = numberValue(transaction.fees);
    const enteredCurrency = normalizeCurrency(transaction.currency);
    const normalizedMarketCurrency = resolved && !resolved.conflict
      ? resolved.marketCurrency
      : enteredCurrency;
    const securityType = normalizeSecurityType(
      resolved && !resolved.conflict
        ? resolved.securityType
        : transaction.securityType || transaction.instrumentType,
    );
    const valuationType = normalizeValuationType(
      resolved && !resolved.conflict ? resolved.valuationType : transaction.valuationType,
      securityType,
    );
    const normalizedExchange = securityType === "fund"
      ? ""
      : normalizeExchange(transaction.exchange);

    if (!company) {
      errors.company = "Enter a company or instrument name.";
    }
    if (!isin && !ticker) {
      errors.identifier = "Enter an ISIN or ticker.";
    }
    if (isin && !/^[A-Z0-9]{12}$/.test(isin)) {
      errors.isin = "ISIN must contain 12 letters or numbers.";
    }
    if (!date) {
      errors.executedAt = "Choose a valid execution date and time.";
    } else if (
      status === "executed" &&
      !options.allowFutureExecuted &&
      new Date(date).getTime() > (options.now ? new Date(options.now).getTime() : Date.now())
    ) {
      errors.executedAt = "Executed transactions cannot be dated in the future. Correct the date or mark the record pending.";
    }
    if (!["buy", "sell"].includes(side)) {
      errors.side = "Choose buy or sell.";
    }
    if (!["executed", "pending", "cancelled"].includes(status)) {
      errors.status = "Choose a transaction status.";
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      errors.quantity = "Quantity must be greater than zero.";
    }
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      errors.unitPrice = "Unit price must be greater than zero.";
    }
    if (!Number.isFinite(fees) || fees < 0) {
      errors.fees = "Fees cannot be negative.";
    }
    if (!/^[A-Z]{3}$/.test(enteredCurrency)) {
      errors.currency = "Choose a three-letter currency.";
    }
    if (resolved?.conflict) {
      errors.identifier = `${normalizeTicker(transaction.ticker)} identifies a different instrument from ${normalizeIsin(transaction.isin)}.`;
    } else if (
      resolved &&
      enteredCurrency &&
      enteredCurrency !== resolved.marketCurrency
    ) {
      warnings.currency = `${resolved.company} is quoted in ${resolved.marketCurrency}; change the market currency from ${enteredCurrency}. The EUR-settled unit cost remains unchanged.`;
    }
    if (!/^[A-Z]{3}$/.test(feeCurrency)) {
      errors.feesCurrency = "Choose a valid fee currency.";
    }
    if (settlement !== "EUR") {
      errors.settlementCurrency = "Unit cost must be valued in EUR.";
    }
    if (feeCurrency !== "EUR") {
      errors.feesCurrency = "Fees must be entered in EUR.";
    }

    return {
      valid: Object.keys(errors).length === 0,
      errors,
      warnings,
      instrument: resolved,
      normalized: {
        company,
        isin,
        ticker,
        executedAt: date,
        exchange: normalizedExchange,
        market: securityType === "fund" ? "Fund / NAV" : cleanText(transaction.market),
        quoteSymbol: securityType === "fund"
          ? ""
          : normalizeTicker(transaction.quoteSymbol),
        securityType,
        instrumentType: securityType,
        valuationType,
        side,
        status,
        quantity,
        unitPrice,
        fees,
        currency: normalizedMarketCurrency,
        feesCurrency: feeCurrency,
        settlementCurrency: settlement,
      },
    };
  }

  function validatePositionSequence(transactions) {
    const states = new Map();
    const sorted = [...transactions]
      .filter((record) => record.status === "executed")
      .sort((a, b) => {
        const byDate = new Date(a.executedAt) - new Date(b.executedAt);
        return byDate || String(a.id).localeCompare(String(b.id));
      });

    for (const transaction of sorted) {
      const key = holdingKey(transaction);
      const current = states.get(key) || 0;
      const quantity = numberValue(transaction.quantity);
      const next = transaction.side === "sell" ? current - quantity : current + quantity;
      if (next < -EPSILON) {
        return {
          valid: false,
          transaction,
          available: current,
          requested: quantity,
          message: `This sale exceeds the ${current} shares available at that point in time.`,
        };
      }
      states.set(key, Math.max(0, next));
    }

    return { valid: true };
  }

  function applyExecutedTransaction(state, transaction) {
    const quantity = numberValue(transaction.quantity);
    const unitPrice = numberValue(transaction.unitPrice);
    const fees = numberValue(transaction.fees);

    if (transaction.side === "buy") {
      state.shares += quantity;
      state.grossBasis += quantity * unitPrice;
      state.feeBasis += fees;
      return;
    }

    const remaining = Math.max(0, state.shares - quantity);
    const retainedRatio = state.shares > EPSILON ? remaining / state.shares : 0;
    state.grossBasis *= retainedRatio;
    state.feeBasis *= retainedRatio;
    state.shares = remaining;
  }

  function isFutureExecutedTransaction(transaction, now = new Date()) {
    if (cleanText(transaction && transaction.status).toLowerCase() !== "executed") {
      return false;
    }
    const executedAt = canonicalDatetime(transaction.executedAt);
    const currentTime = new Date(now).getTime();
    return Boolean(
      executedAt &&
      Number.isFinite(currentTime) &&
      new Date(executedAt).getTime() > currentTime
    );
  }

  function futureExecutedTransactions(transactions, now = new Date()) {
    return (Array.isArray(transactions) ? transactions : []).filter(
      (transaction) => isFutureExecutedTransaction(transaction, now),
    );
  }

  function calculateHoldings(transactions, quotes) {
    const quoteStore = quotes || {};
    const groups = new Map();

    for (const rawTransaction of transactions) {
      const transaction = normalizeInstrumentMetadata(rawTransaction);
      const key = holdingKey(transaction);
      if (!key || transaction.status !== "executed") {
        continue;
      }
      if (!groups.has(key)) {
        groups.set(key, []);
      }
      groups.get(key).push(transaction);
    }

    const holdings = [];
    for (const [key, records] of groups) {
      const sorted = [...records].sort((a, b) => {
        const byDate = new Date(a.executedAt) - new Date(b.executedAt);
        return byDate || String(a.id).localeCompare(String(b.id));
      });
      const state = { shares: 0, grossBasis: 0, feeBasis: 0 };
      for (const transaction of sorted) {
        applyExecutedTransaction(state, transaction);
      }
      if (state.shares <= EPSILON) {
        continue;
      }

      const latest = sorted[sorted.length - 1];
      const quote = quoteStore[key] || null;
      const quotePrice = quote ? numberValue(quote.price) : Number.NaN;
      const hasQuote = Number.isFinite(quotePrice) && quotePrice > 0;
      const investedCapital = state.grossBasis + state.feeBasis;
      const currentValue = hasQuote ? state.shares * quotePrice : null;
      const unrealizedGain = hasQuote ? currentValue - investedCapital : null;

      holdings.push({
        key,
        instrumentId: instrumentIdentifier(latest),
        company: latest.company,
        ticker: latest.ticker,
        isin: latest.isin,
        exchange: latest.exchange || "",
        market: latest.market || "",
        quoteSymbol: latest.quoteSymbol || latest.ticker || "",
        securityType: latest.securityType || "unknown",
        instrumentType: latest.securityType || "unknown",
        valuationType: latest.valuationType ||
          (latest.securityType === "fund" ? "nav" : "market"),
        marketCurrency: latest.currency,
        currency: settlementCurrency(latest),
        shares: state.shares,
        averageBuyPrice: state.shares ? state.grossBasis / state.shares : 0,
        breakEven: state.shares ? investedCapital / state.shares : 0,
        grossBasis: state.grossBasis,
        feeBasis: state.feeBasis,
        investedCapital,
        quote: hasQuote ? { ...quote, price: quotePrice } : null,
        currentQuote: hasQuote ? quotePrice : null,
        currentValue,
        unrealizedGain,
        unrealizedPercent: hasQuote && investedCapital > 0
          ? (unrealizedGain / investedCapital) * 100
          : null,
        transactionCount: sorted.length,
        transactions: sorted,
      });
    }

    return holdings.sort((a, b) => {
      const valueA = a.currentValue ?? a.investedCapital;
      const valueB = b.currentValue ?? b.investedCapital;
      return valueB - valueA;
    });
  }

  function holdingTimeline(holding, quotePrice, options = {}) {
    const state = { shares: 0, grossBasis: 0, feeBasis: 0 };
    const latestQuote = Number.isFinite(Number(quotePrice))
      ? Number(quotePrice)
      : holding.currentQuote;

    const asOf = options.asOf ? new Date(options.asOf) : null;
    return holding.transactions
      .filter((transaction) => !asOf || new Date(transaction.executedAt) <= asOf)
      .map((transaction) => {
        applyExecutedTransaction(state, transaction);
        const investedCapital = state.grossBasis + state.feeBasis;
        return {
          at: transaction.executedAt,
          shares: state.shares,
          investedCapital,
          marketValue: Number.isFinite(latestQuote) ? state.shares * latestQuote : null,
          side: transaction.side,
          quantity: numberValue(transaction.quantity),
        };
      });
  }

  function localDateKey(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "";
    }
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }

  function holdingDailySeries(holding, historyPoints, options = {}) {
    if (!Array.isArray(historyPoints) || !historyPoints.length) {
      return [];
    }

    const sortedPoints = [...historyPoints].sort((a, b) => a.date.localeCompare(b.date));
    const transactions = [...holding.transactions].sort(
      (a, b) => new Date(a.executedAt) - new Date(b.executedAt),
    );
    if (!transactions.length) {
      return [];
    }

    const firstPurchaseDate = localDateKey(transactions[0].executedAt);
    const state = { shares: 0, grossBasis: 0, feeBasis: 0 };
    let transactionIndex = 0;
    const points = [];
    const asOfDate = options.asOf ? localDateKey(options.asOf) : "";
    const asOfTime = options.asOf ? new Date(options.asOf).getTime() : Infinity;

    for (const history of sortedPoints) {
      if (history.date < firstPurchaseDate || (asOfDate && history.date > asOfDate)) {
        continue;
      }
      while (
        transactionIndex < transactions.length &&
        localDateKey(transactions[transactionIndex].executedAt) <= history.date &&
        new Date(transactions[transactionIndex].executedAt).getTime() <= asOfTime
      ) {
        applyExecutedTransaction(state, transactions[transactionIndex]);
        transactionIndex += 1;
      }
      const price = numberValue(history.price);
      if (state.shares <= EPSILON || !Number.isFinite(price) || price <= 0) {
        continue;
      }
      points.push({
        at: `${history.date}T12:00:00.000Z`,
        date: history.date,
        shares: state.shares,
        investedCapital: state.grossBasis + state.feeBasis,
        marketValue: state.shares * price,
        marketPrice: price,
      });
    }

    return points;
  }

  function portfolioDailySeries(holdings, marketHistory, options = {}) {
    if (!Array.isArray(holdings) || !holdings.length) {
      return [];
    }
    const history = marketHistory || {};
    const dates = new Set();
    const asOfDate = options.asOf ? localDateKey(options.asOf) : "";
    const asOfTime = options.asOf ? new Date(options.asOf).getTime() : Infinity;
    const positionStates = holdings.map((holding) => {
      const points = [...(history[holding.key]?.points || [])]
        .sort((a, b) => a.date.localeCompare(b.date));
      const transactions = [...holding.transactions].sort(
        (a, b) => new Date(a.executedAt) - new Date(b.executedAt),
      );
      transactions.forEach((transaction) => {
        const date = localDateKey(transaction.executedAt);
        if (date) {
          dates.add(date);
        }
      });
      points.forEach((point) => dates.add(point.date));
      const quoteDate = holding.quote
        ? localDateKey(holding.quote.asOf || holding.quote.updatedAt)
        : "";
      if (quoteDate) {
        dates.add(quoteDate);
      }
      return {
        holding,
        transactions,
        points,
        transactionIndex: 0,
        pointIndex: 0,
        state: { shares: 0, grossBasis: 0, feeBasis: 0 },
        latestPrice: null,
        quoteDate,
        wasActive: false,
        wasCovered: false,
      };
    });

    const result = [];
    for (const date of [...dates].sort()) {
      if (asOfDate && date > asOfDate) {
        continue;
      }
      let investedCapital = 0;
      let marketValue = 0;
      let activeHoldings = 0;
      let coveredHoldings = 0;
      let coverageAddedValue = 0;
      let transactionCount = 0;
      const newlyCoveredHoldings = [];
      const transactionHoldings = [];

      for (const position of positionStates) {
        const previousTransactionIndex = position.transactionIndex;
        while (
          position.transactionIndex < position.transactions.length &&
          localDateKey(position.transactions[position.transactionIndex].executedAt) <= date &&
          new Date(position.transactions[position.transactionIndex].executedAt).getTime() <= asOfTime
        ) {
          applyExecutedTransaction(
            position.state,
            position.transactions[position.transactionIndex],
          );
          position.transactionIndex += 1;
        }
        const appliedTransactions = position.transactionIndex - previousTransactionIndex;
        if (appliedTransactions > 0) {
          transactionCount += appliedTransactions;
          transactionHoldings.push(position.holding.company);
        }
        while (
          position.pointIndex < position.points.length &&
          position.points[position.pointIndex].date <= date
        ) {
          position.latestPrice = numberValue(position.points[position.pointIndex].price);
          position.pointIndex += 1;
        }

        const isActive = position.state.shares > EPSILON;
        let positionMarketValue = null;
        if (isActive) {
          activeHoldings += 1;
          investedCapital += position.state.grossBasis + position.state.feeBasis;
          let price = position.latestPrice;
          if (
            position.quoteDate === date &&
            Number.isFinite(numberValue(position.holding.currentQuote)) &&
            numberValue(position.holding.currentQuote) > 0
          ) {
            price = numberValue(position.holding.currentQuote);
          }
          if (Number.isFinite(price) && price > 0) {
            positionMarketValue = position.state.shares * price;
            marketValue += positionMarketValue;
            coveredHoldings += 1;
            if (position.wasActive && !position.wasCovered) {
              coverageAddedValue += positionMarketValue;
              newlyCoveredHoldings.push(position.holding.company);
            }
          }
        }

        position.wasActive = isActive;
        position.wasCovered = isActive && positionMarketValue != null;
      }

      if (activeHoldings === 0) {
        continue;
      }
      result.push({
        at: `${date}T12:00:00.000Z`,
        date,
        investedCapital,
        marketValue: coveredHoldings > 0 ? marketValue : null,
        activeHoldings,
        coveredHoldings,
        transactionCount,
        transactionHoldings: [...new Set(transactionHoldings)],
        coverageAddedValue,
        newlyCoveredHoldings: [...new Set(newlyCoveredHoldings)],
      });
    }

    return result;
  }

  function median(values) {
    if (!values.length) {
      return 0;
    }
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2
      ? sorted[middle]
      : (sorted[middle - 1] + sorted[middle]) / 2;
  }

  function notablePortfolioChange(series) {
    if (!Array.isArray(series) || series.length < 2) {
      return null;
    }

    const comparisons = series.slice(1).map((point, index) => {
      const previous = series[index];
      if (!Number.isFinite(point.marketValue) || !Number.isFinite(previous.marketValue)) {
        return null;
      }
      const marketValueChange = point.marketValue - previous.marketValue;
      const coverageAddedValue = Number.isFinite(point.coverageAddedValue)
        ? point.coverageAddedValue
        : 0;
      return {
        point,
        previous,
        marketValueChange,
        comparableMarketValueChange: marketValueChange - coverageAddedValue,
        investedCapitalChange: point.investedCapital - previous.investedCapital,
        coverageAddedValue,
      };
    }).filter(Boolean);

    const baselineMagnitude = median(comparisons
      .filter((comparison) => (
        comparison.coverageAddedValue <= EPSILON &&
        comparison.point.transactionCount === 0
      ))
      .map((comparison) => Math.abs(comparison.marketValueChange)));

    let notable = null;
    for (const comparison of comparisons) {
      const previousValue = Math.max(
        Math.abs(comparison.previous.marketValue),
        Math.abs(comparison.previous.investedCapital),
        1,
      );
      const threshold = Math.max(1, previousValue * 0.02, baselineMagnitude * 2.5);
      let kind = "";
      if (
        comparison.coverageAddedValue >= threshold &&
        comparison.point.newlyCoveredHoldings?.length
      ) {
        kind = "coverage";
      } else if (
        Math.abs(comparison.investedCapitalChange) >= threshold &&
        comparison.point.transactionCount > 0
      ) {
        kind = "transaction";
      } else if (Math.abs(comparison.marketValueChange) >= threshold) {
        kind = "market";
      }
      if (!kind) {
        continue;
      }
      notable = {
        ...comparison,
        kind,
        threshold,
      };
    }

    return notable;
  }

  function holdingSortValue(holding, key) {
    if (key === "instrument") {
      return `${holding.company || ""} ${holding.ticker || ""}`.toLocaleLowerCase();
    }
    if (key === "shares") {
      return holding.shares;
    }
    if (key === "average") {
      return holding.averageBuyPrice;
    }
    if (key === "quote") {
      return holding.currentQuote;
    }
    if (key === "return") {
      return holding.unrealizedGain;
    }
    return holding.investedCapital;
  }

  function sortHoldings(holdings, key = "capital", direction = "desc") {
    const multiplier = direction === "asc" ? 1 : -1;
    return [...holdings].sort((left, right) => {
      const leftValue = holdingSortValue(left, key);
      const rightValue = holdingSortValue(right, key);
      const leftMissing = leftValue == null || Number.isNaN(leftValue);
      const rightMissing = rightValue == null || Number.isNaN(rightValue);
      if (leftMissing || rightMissing) {
        if (leftMissing && rightMissing) {
          return left.company.localeCompare(right.company);
        }
        return leftMissing ? 1 : -1;
      }
      const comparison = typeof leftValue === "string"
        ? leftValue.localeCompare(String(rightValue))
        : Number(leftValue) - Number(rightValue);
      return comparison === 0
        ? left.company.localeCompare(right.company)
        : comparison * multiplier;
    });
  }

  function portfolioSummary(holdings, currency) {
    const selected = holdings.filter((holding) => holding.currency === currency);
    const priced = selected.filter((holding) => holding.currentValue != null);
    const investedCapital = selected.reduce(
      (total, holding) => total + holding.investedCapital,
      0,
    );
    const marketValue = priced.reduce((total, holding) => total + holding.currentValue, 0);
    const pricedBasis = priced.reduce((total, holding) => total + holding.investedCapital, 0);
    const unrealizedGain = marketValue - pricedBasis;

    return {
      holdings: selected,
      holdingCount: selected.length,
      pricedCount: priced.length,
      transactionCount: selected.reduce(
        (total, holding) => total + holding.transactionCount,
        0,
      ),
      investedCapital,
      marketValue,
      pricedBasis,
      unrealizedGain,
      unrealizedPercent: pricedBasis > 0
        ? (unrealizedGain / pricedBasis) * 100
        : null,
    };
  }

  return Object.freeze({
    EPSILON,
    cleanText,
    normalizeCurrency,
    normalizeIsin,
    normalizeTicker,
    normalizeExchange,
    normalizeSecurityType,
    normalizeValuationType,
    settlementCurrency,
    feesCurrency,
    instrumentIdentifier,
    holdingKey,
    canonicalDatetime,
    normalizeDecimal,
    numberValue,
    transactionFingerprint,
    transactionTotal,
    findExactDuplicates,
    isLikelyNearDuplicate,
    findNearDuplicates,
    findIdentifierConflicts,
    resolveInstrument,
    normalizeInstrumentMetadata,
    validateTransaction,
    validatePositionSequence,
    isFutureExecutedTransaction,
    futureExecutedTransactions,
    calculateHoldings,
    holdingTimeline,
    holdingDailySeries,
    portfolioDailySeries,
    notablePortfolioChange,
    sortHoldings,
    portfolioSummary,
  });
});
