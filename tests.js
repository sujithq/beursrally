"use strict";

const assert = require("assert");
const Logic = require("./logic.js");

const tests = [];

function test(name, run) {
  tests.push({ name, run });
}

function closeTo(actual, expected, epsilon = 1e-8) {
  assert.ok(
    Math.abs(Number(actual) - Number(expected)) <= epsilon,
    `Expected ${actual} to be within ${epsilon} of ${expected}`,
  );
}

function transaction(overrides = {}) {
  return {
    id: "tx-1",
    company: "Akamai Technologies Ord Shs",
    ticker: "AKAM",
    isin: "US00971T1016",
    executedAt: "2026-11-23T16:37:10.000Z",
    side: "buy",
    status: "executed",
    quantity: 2,
    unitPrice: 10,
    fees: 1,
    currency: "EUR",
    source: "user",
    ...overrides,
  };
}

test("normalizes exact duplicate fingerprint fields", () => {
  const first = transaction({
    ticker: " akam ",
    isin: "us00971t1016",
    executedAt: "2026-11-23T17:37:10+01:00",
    side: "BUY",
    quantity: "59.000",
    unitPrice: "81.7988135600",
    fees: "21.890",
    currency: "eur",
  });
  const second = transaction({
    id: "tx-2",
    isin: "US00971T1016",
    executedAt: "2026-11-23T16:37:10.000Z",
    quantity: 59,
    unitPrice: 81.79881356,
    fees: 21.89,
    currency: "EUR",
    company: "Akamai (spelling does not affect the fingerprint)",
    status: "pending",
  });

  assert.strictEqual(
    Logic.transactionFingerprint(first),
    Logic.transactionFingerprint(second),
  );
  assert.deepStrictEqual(Logic.findExactDuplicates(second, [first]), [first]);
});

test("excludes the record being edited from duplicate results", () => {
  const existing = transaction();
  assert.strictEqual(
    Logic.findExactDuplicates(existing, [existing], existing.id).length,
    0,
  );
});

test("requires a near-duplicate only for close same-instrument trades", () => {
  const existing = transaction({ quantity: 59, unitPrice: 81.8, fees: 21.89 });
  const likely = transaction({
    id: "tx-near",
    executedAt: "2026-11-23T16:42:10.000Z",
    quantity: 59,
    unitPrice: 81.81,
    fees: 22.1,
  });
  const distant = transaction({
    id: "tx-distant",
    executedAt: "2026-11-25T16:42:10.000Z",
    quantity: 59,
    unitPrice: 81.81,
    fees: 22.1,
  });

  assert.strictEqual(Logic.isLikelyNearDuplicate(likely, existing), true);
  assert.strictEqual(Logic.isLikelyNearDuplicate(distant, existing), false);
  assert.deepStrictEqual(Logic.findExactDuplicates(likely, [existing]), []);
  assert.deepStrictEqual(Logic.findNearDuplicates(likely, [existing]), [existing]);
});

test("does not flag different currencies or opposite sides as duplicates", () => {
  const existing = transaction();
  assert.strictEqual(
    Logic.isLikelyNearDuplicate(transaction({ id: "other", currency: "USD" }), existing),
    false,
  );
  assert.strictEqual(
    Logic.isLikelyNearDuplicate(transaction({ id: "other", side: "sell" }), existing),
    false,
  );
});

test("blocks one ISIN from being assigned to a materially different company", () => {
  const nvidia = transaction({
    company: "NVIDIA Ord Shs",
    ticker: "NVDA",
    isin: "US67066G1040",
  });
  const microsoftWithNvidiaIsin = transaction({
    id: "microsoft-wrong-isin",
    company: "Microsoft Ord Shs",
    ticker: "MSFT",
    isin: "US67066G1040",
  });
  const bpost = transaction({
    id: "bpost",
    company: "Bpost Ord Shs",
    isin: "BE0974268972",
  });
  const atenorWithBpostIsin = transaction({
    id: "atenor-wrong-isin",
    company: "Atenor Ord Shs",
    isin: "BE0974268972",
  });
  const atenordSpellingVariant = transaction({
    id: "atenord-spelling",
    company: "Atenord Ord Shs",
    isin: "BE0003837540",
  });
  const atenor = transaction({
    id: "atenor",
    company: "Atenor Ord Shs",
    isin: "BE0003837540",
  });

  assert.deepStrictEqual(
    Logic.findIdentifierConflicts(microsoftWithNvidiaIsin, [nvidia]),
    [nvidia],
  );
  assert.deepStrictEqual(
    Logic.findIdentifierConflicts(atenorWithBpostIsin, [bpost]),
    [bpost],
  );
  assert.deepStrictEqual(
    Logic.findIdentifierConflicts(atenordSpellingVariant, [atenor]),
    [],
  );
});

test("defaults fees and investment basis to EUR settlement while retaining market currency", () => {
  const validation = Logic.validateTransaction(transaction({
    currency: "USD",
    unitPrice: 83.07,
    fees: 5.29,
  }));
  const record = transaction({
    currency: "USD",
    quantity: 1,
    unitPrice: 83.07,
    fees: 5.29,
  });
  const holding = Logic.calculateHoldings([record])[0];

  assert.strictEqual(validation.valid, true);
  assert.strictEqual(validation.normalized.currency, "USD");
  assert.strictEqual(validation.normalized.settlementCurrency, "EUR");
  assert.strictEqual(validation.normalized.feesCurrency, "EUR");
  assert.strictEqual(Logic.holdingKey(record), "ISIN:US00971T1016::EUR");
  assert.strictEqual(holding.currency, "EUR");
  assert.strictEqual(holding.marketCurrency, "USD");
  closeTo(holding.investedCapital, 88.36);
});

test("resolves Coca-Cola metadata without repricing the EUR-settled cost", () => {
  const raw = transaction({
    company: "Coca Cola Ord Shs",
    ticker: "",
    isin: "US1912161007",
    executedAt: "2026-12-11T14:32:46.000Z",
    quantity: 1,
    unitPrice: 89.14,
    fees: 5.31,
    currency: "EUR",
  });
  const validation = Logic.validateTransaction(raw, {
    now: "2026-12-10T06:02:15.544Z",
    allowFutureExecuted: true,
  });

  assert.strictEqual(validation.valid, true);
  assert.match(validation.warnings.currency, /quoted in USD/);
  assert.strictEqual(validation.normalized.company, "The Coca-Cola Company");
  assert.strictEqual(validation.normalized.ticker, "KO");
  assert.strictEqual(validation.normalized.isin, "US1912161007");
  assert.strictEqual(validation.normalized.currency, "USD");
  assert.strictEqual(validation.normalized.settlementCurrency, "EUR");
  assert.strictEqual(validation.normalized.feesCurrency, "EUR");
  closeTo(validation.normalized.unitPrice, 89.14);
  closeTo(validation.normalized.fees, 5.31);

  const holding = Logic.calculateHoldings(
    [raw],
    {
      "ISIN:US1912161007::EUR": {
        price: 64,
        currency: "EUR",
        source: "published",
      },
    },
  )[0];
  assert.strictEqual(holding.marketCurrency, "USD");
  assert.strictEqual(holding.currency, "EUR");
  closeTo(holding.investedCapital, 94.45);
  closeTo(holding.currentValue, 64);
  closeTo(holding.unrealizedGain, -30.45);
});

test("validates future executed records without changing their date", () => {
  const future = transaction({
    company: "Coca Cola Ord Shs",
    ticker: "",
    isin: "US1912161007",
    executedAt: "2026-12-11T14:32:46.000Z",
    quantity: 1,
    unitPrice: 89.14,
    fees: 5.31,
    currency: "USD",
  });
  const now = "2026-12-10T06:02:15.544Z";
  const rejected = Logic.validateTransaction(future, { now });
  const preserved = Logic.validateTransaction(future, {
    now,
    allowFutureExecuted: true,
  });
  const pending = Logic.validateTransaction({ ...future, status: "pending" }, { now });

  assert.match(rejected.errors.executedAt, /future/);
  assert.strictEqual(preserved.valid, true);
  assert.strictEqual(preserved.normalized.executedAt, "2026-12-11T14:32:46.000Z");
  assert.strictEqual(pending.valid, true);
  assert.strictEqual(Logic.isFutureExecutedTransaction(future, now), true);
  assert.deepStrictEqual(
    Logic.futureExecutedTransactions([future], now).map((record) => record.id),
    [future.id],
  );
});

test("keeps future executed purchases out of historical charts", () => {
  const current = transaction({
    id: "current-buy",
    isin: "US0000000001",
    company: "Current Position",
    executedAt: "2026-12-01T10:00:00Z",
    quantity: 1,
    unitPrice: 10,
    fees: 0,
  });
  const future = transaction({
    id: "future-buy",
    isin: "US1912161007",
    company: "Coca Cola Ord Shs",
    executedAt: "2026-12-11T14:32:46Z",
    quantity: 1,
    unitPrice: 89.14,
    fees: 5.31,
    currency: "USD",
  });
  const holdings = Logic.calculateHoldings([current, future]);
  const currentHolding = holdings.find((holding) => holding.isin === "US0000000001");
  const futureHolding = holdings.find((holding) => holding.isin === "US1912161007");
  const series = Logic.portfolioDailySeries(holdings, {
    [currentHolding.key]: { points: [
      { date: "2026-12-01", price: 11 },
      { date: "2026-12-10", price: 12 },
    ] },
    [futureHolding.key]: { points: [
      { date: "2026-12-11", price: 65 },
    ] },
  }, {
    asOf: "2026-12-10T06:02:15.544Z",
  });

  assert.strictEqual(series.length, 2);
  assert.strictEqual(series.at(-1).date, "2026-12-10");
  assert.strictEqual(series.at(-1).activeHoldings, 1);
  closeTo(series.at(-1).investedCapital, 10);
  assert.deepStrictEqual(
    Logic.holdingDailySeries(futureHolding, [
      { date: "2026-12-11", price: 65 },
    ], {
      asOf: "2026-12-10T06:02:15.544Z",
    }),
    [],
  );
});

test("re-imported Coca-Cola records remain exact duplicates after resolution", () => {
  const raw = transaction({
    company: "Coca Cola Ord Shs",
    ticker: "",
    isin: "US1912161007",
    executedAt: "2026-12-11T14:32:46.000Z",
    quantity: 1,
    unitPrice: 89.14,
    fees: 5.31,
    currency: "EUR",
  });
  const normalized = Logic.validateTransaction(raw, {
    allowFutureExecuted: true,
  }).normalized;
  const existing = {
    ...raw,
    id: "stored",
    ...normalized,
  };
  const imported = {
    ...raw,
    id: "imported",
    ...normalized,
  };

  assert.strictEqual(Logic.findExactDuplicates(imported, [existing]).length, 1);
  assert.strictEqual(Logic.findNearDuplicates(imported, [existing]).length, 0);
});

test("computes buy and sell transaction totals", () => {
  assert.deepStrictEqual(
    Logic.transactionTotal(transaction({ quantity: 2.5, unitPrice: 9.99, fees: 1.25 })),
    { gross: 24.975, fees: 1.25, cash: 26.225 },
  );
  assert.deepStrictEqual(
    Logic.transactionTotal(transaction({
      side: "sell",
      quantity: 2.5,
      unitPrice: 9.99,
      fees: 1.25,
    })),
    { gross: 24.975, fees: 1.25, cash: 23.725 },
  );
});

test("calculates weighted average, fee break-even, value, and unrealized return", () => {
  const records = [
    transaction({ id: "buy-1", quantity: 2, unitPrice: 10, fees: 1 }),
    transaction({ id: "buy-2", quantity: 3, unitPrice: 14, fees: 2 }),
  ];
  const key = Logic.holdingKey(records[0]);
  const holding = Logic.calculateHoldings(records, {
    [key]: { price: 15, currency: "EUR", updatedAt: "2026-12-01T00:00:00.000Z" },
  })[0];

  assert.strictEqual(holding.shares, 5);
  closeTo(holding.averageBuyPrice, 12.4);
  closeTo(holding.breakEven, 13);
  closeTo(holding.investedCapital, 65);
  closeTo(holding.currentValue, 75);
  closeTo(holding.unrealizedGain, 10);
  closeTo(holding.unrealizedPercent, (10 / 65) * 100);
});

test("proportionally removes remaining basis after a sale", () => {
  const records = [
    transaction({ id: "buy-1", executedAt: "2026-01-01T10:00:00Z", quantity: 2, unitPrice: 10, fees: 1 }),
    transaction({ id: "buy-2", executedAt: "2026-01-02T10:00:00Z", quantity: 3, unitPrice: 14, fees: 2 }),
    transaction({ id: "sell-1", executedAt: "2026-01-03T10:00:00Z", side: "sell", quantity: 2, unitPrice: 18, fees: 1.5 }),
  ];
  const holding = Logic.calculateHoldings(records)[0];

  assert.strictEqual(holding.shares, 3);
  closeTo(holding.averageBuyPrice, 12.4);
  closeTo(holding.breakEven, 13);
  closeTo(holding.investedCapital, 39);
  closeTo(holding.grossBasis, 37.2);
  closeTo(holding.feeBasis, 1.8);
});

test("excludes pending and cancelled records from holdings", () => {
  const records = [
    transaction({ id: "executed", quantity: 2 }),
    transaction({ id: "pending", quantity: 8, status: "pending" }),
    transaction({ id: "cancelled", quantity: 11, status: "cancelled" }),
  ];
  const holdings = Logic.calculateHoldings(records);

  assert.strictEqual(holdings.length, 1);
  assert.strictEqual(holdings[0].shares, 2);
});

test("groups market currencies by their explicit settlement currency", () => {
  const records = [
    transaction({ id: "eur", currency: "EUR", quantity: 2 }),
    transaction({
      id: "usd-settled-eur",
      currency: "USD",
      quantity: 3,
      settlementCurrency: "EUR",
      feesCurrency: "EUR",
    }),
  ];
  const holdings = Logic.calculateHoldings(records);

  assert.strictEqual(holdings.length, 1);
  assert.strictEqual(holdings[0].currency, "EUR");
  assert.strictEqual(holdings[0].shares, 5);
  assert.strictEqual(holdings[0].marketCurrency, "USD");
  assert.strictEqual(Logic.portfolioSummary(holdings, "EUR").holdings[0].shares, 5);
  assert.strictEqual(Logic.portfolioSummary(holdings, "GBP").investedCapital, 0);
});

test("keeps ticker-only instruments on different exchanges separate", () => {
  const records = [
    transaction({
      id: "us-acme",
      isin: "",
      ticker: "ACME",
      company: "Contoso North",
      exchange: "NYSE",
      currency: "USD",
    }),
    transaction({
      id: "ca-acme",
      isin: "",
      ticker: "ACME",
      company: "Contoso Canada",
      exchange: "TSX",
      currency: "CAD",
    }),
  ];
  const holdings = Logic.calculateHoldings(records);

  assert.strictEqual(holdings.length, 2);
  assert.deepStrictEqual(
    holdings.map((holding) => holding.key).sort(),
    ["TICKER:ACME@NYSE::EUR", "TICKER:ACME@TSX::EUR"],
  );
  assert.strictEqual(Logic.isLikelyNearDuplicate(records[0], records[1]), false);
});

test("rejects non-EUR fee or settlement currencies", () => {
  const invalidFees = Logic.validateTransaction(transaction({
    currency: "USD",
    settlementCurrency: "EUR",
    feesCurrency: "USD",
  }));
  const invalidSettlement = Logic.validateTransaction(transaction({
    currency: "USD",
    settlementCurrency: "USD",
    feesCurrency: "EUR",
  }));

  assert.strictEqual(invalidFees.valid, false);
  assert.strictEqual(invalidSettlement.valid, false);
  assert.match(invalidFees.errors.feesCurrency, /EUR/);
  assert.match(invalidSettlement.errors.settlementCurrency, /EUR/);
});

test("blocks an executed sale that exceeds available shares", () => {
  const records = [
    transaction({ id: "buy", executedAt: "2026-01-01T10:00:00Z", quantity: 2 }),
    transaction({ id: "sell", executedAt: "2026-01-02T10:00:00Z", side: "sell", quantity: 3 }),
  ];
  const result = Logic.validatePositionSequence(records);

  assert.strictEqual(result.valid, false);
  assert.strictEqual(result.available, 2);
  assert.strictEqual(result.requested, 3);
});

test("reconstructs daily invested and market value from transaction history", () => {
  const records = [
    transaction({
      id: "buy-1",
      executedAt: "2026-01-01T10:00:00Z",
      quantity: 2,
      unitPrice: 10,
      fees: 1,
    }),
    transaction({
      id: "buy-2",
      executedAt: "2026-01-03T10:00:00Z",
      quantity: 3,
      unitPrice: 14,
      fees: 2,
    }),
  ];
  const holding = Logic.calculateHoldings(records)[0];
  const daily = Logic.holdingDailySeries(holding, [
    { date: "2025-12-31", price: 9 },
    { date: "2026-01-01", price: 11 },
    { date: "2026-01-02", price: 12 },
    { date: "2026-01-03", price: 12 },
  ]);

  assert.strictEqual(daily.length, 3);
  assert.strictEqual(daily[0].date, "2026-01-01");
  closeTo(daily[0].shares, 2);
  closeTo(daily[0].investedCapital, 21);
  closeTo(daily[0].marketValue, 22);
  closeTo(daily[1].marketValue, 24);
  closeTo(daily[2].shares, 5);
  closeTo(daily[2].investedCapital, 65);
  closeTo(daily[2].marketValue, 60);
});

test("aggregates daily invested and market value for the whole portfolio", () => {
  const records = [
    transaction({
      id: "h1",
      isin: "US0000000001",
      executedAt: "2026-01-01T10:00:00Z",
      quantity: 2,
      unitPrice: 10,
      fees: 1,
    }),
    transaction({
      id: "h2",
      isin: "US0000000002",
      executedAt: "2026-01-02T10:00:00Z",
      quantity: 3,
      unitPrice: 5,
      fees: 0.5,
    }),
  ];
  const holdings = Logic.calculateHoldings(records);
  const [h1, h2] = holdings.sort((a, b) => a.key.localeCompare(b.key));
  const series = Logic.portfolioDailySeries(holdings, {
    [h1.key]: { points: [
      { date: "2026-01-01", price: h1.isin === "US0000000001" ? 11 : 6 },
      { date: "2026-01-02", price: h1.isin === "US0000000001" ? 12 : 6 },
      { date: "2026-01-03", price: h1.isin === "US0000000001" ? 13 : 7 },
    ] },
    [h2.key]: { points: [
      { date: "2026-01-01", price: h2.isin === "US0000000002" ? 5 : 12 },
      { date: "2026-01-02", price: h2.isin === "US0000000002" ? 6 : 12 },
      { date: "2026-01-03", price: h2.isin === "US0000000002" ? 7 : 13 },
    ] },
  });

  assert.strictEqual(series.length, 3);
  assert.strictEqual(series[0].activeHoldings, 1);
  assert.strictEqual(series[0].coveredHoldings, 1);
  closeTo(series[0].investedCapital, 21);
  closeTo(series[0].marketValue, 22);
  assert.strictEqual(series[1].activeHoldings, 2);
  assert.strictEqual(series[1].coveredHoldings, 2);
  closeTo(series[1].investedCapital, 36.5);
  closeTo(series[1].marketValue, 42);
  closeTo(series[2].marketValue, 47);
});

test("attributes a material step caused by newly available history coverage", () => {
  const records = [
    transaction({
      id: "coverage-h1",
      isin: "US0000000001",
      company: "Covered First",
      executedAt: "2026-01-01T10:00:00Z",
      quantity: 2,
      unitPrice: 10,
      fees: 1,
    }),
    transaction({
      id: "coverage-h2",
      isin: "US0000000002",
      company: "Covered Later",
      executedAt: "2026-01-01T11:00:00Z",
      quantity: 3,
      unitPrice: 5,
      fees: 0.5,
    }),
  ];
  const holdings = Logic.calculateHoldings(records);
  const h1 = holdings.find((holding) => holding.isin === "US0000000001");
  const h2 = holdings.find((holding) => holding.isin === "US0000000002");
  const series = Logic.portfolioDailySeries(holdings, {
    [h1.key]: { points: [
      { date: "2026-01-01", price: 11 },
      { date: "2026-01-02", price: 12 },
      { date: "2026-01-03", price: 13 },
    ] },
    [h2.key]: { points: [
      { date: "2026-01-03", price: 6 },
    ] },
  });

  assert.strictEqual(series[0].activeHoldings, 2);
  assert.strictEqual(series[0].coveredHoldings, 1);
  assert.strictEqual(series[2].coveredHoldings, 2);
  closeTo(series[2].coverageAddedValue, 18);
  assert.deepStrictEqual(series[2].newlyCoveredHoldings, ["Covered Later"]);

  const change = Logic.notablePortfolioChange(series);
  assert.strictEqual(change.kind, "coverage");
  assert.strictEqual(change.point.date, "2026-01-03");
  closeTo(change.marketValueChange, 20);
  closeTo(change.comparableMarketValueChange, 2);
  closeTo(change.investedCapitalChange, 0);
});

test("sorts holdings in either direction and keeps missing quotes last", () => {
  const holdings = [
    { company: "Beta", shares: 3, averageBuyPrice: 4, investedCapital: 12, currentQuote: null, unrealizedGain: null },
    { company: "Alpha", shares: 8, averageBuyPrice: 2, investedCapital: 16, currentQuote: 3, unrealizedGain: 8 },
    { company: "Gamma", shares: 2, averageBuyPrice: 9, investedCapital: 18, currentQuote: 8, unrealizedGain: -2 },
  ];

  assert.deepStrictEqual(
    Logic.sortHoldings(holdings, "instrument", "asc").map((holding) => holding.company),
    ["Alpha", "Beta", "Gamma"],
  );
  assert.deepStrictEqual(
    Logic.sortHoldings(holdings, "capital", "desc").map((holding) => holding.company),
    ["Gamma", "Alpha", "Beta"],
  );
  assert.deepStrictEqual(
    Logic.sortHoldings(holdings, "quote", "desc").map((holding) => holding.company),
    ["Gamma", "Alpha", "Beta"],
  );
  assert.deepStrictEqual(
    Logic.sortHoldings(holdings, "quote", "asc").map((holding) => holding.company),
    ["Alpha", "Gamma", "Beta"],
  );
});

test("builds a quote-driven evolution timeline", () => {
  const records = [
    transaction({ id: "buy-1", executedAt: "2026-01-01T10:00:00Z", quantity: 2, unitPrice: 10, fees: 1 }),
    transaction({ id: "buy-2", executedAt: "2026-01-02T10:00:00Z", quantity: 3, unitPrice: 14, fees: 2 }),
  ];
  const key = Logic.holdingKey(records[0]);
  const holding = Logic.calculateHoldings(records, { [key]: { price: 15 } })[0];
  const timeline = Logic.holdingTimeline(holding, 15);

  assert.strictEqual(timeline.length, 2);
  closeTo(timeline[0].investedCapital, 21);
  closeTo(timeline[0].marketValue, 30);
  closeTo(timeline[1].investedCapital, 65);
  closeTo(timeline[1].marketValue, 75);
});

let failures = 0;
for (const { name, run } of tests) {
  try {
    run();
    process.stdout.write(`✓ ${name}\n`);
  } catch (error) {
    failures += 1;
    process.stderr.write(`✗ ${name}\n${error.stack}\n`);
  }
}

if (failures) {
  process.exitCode = 1;
} else {
  process.stdout.write(`\n${tests.length} focused tests passed.\n`);
}
