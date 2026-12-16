import { extractFePrecisionHistory } from "./quote-utils.mjs";

const USER_AGENT = "KeystonePortfolioFundNavFeed/1.0";

function sleep(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function dateAtUtcMidnight(value) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid fund-history date: ${value}`);
  }
  date.setUTCHours(0, 0, 0, 0);
  return date;
}

export function fePrecisionDate(value) {
  return new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    year: "numeric",
    timeZone: "UTC",
  }).format(dateAtUtcMidnight(value)).replaceAll(",", "");
}

export function fePrecisionRequest(config, fromDate, endDate = new Date()) {
  if (!config?.historyUrl || !config?.projectId || !config?.citiCode) {
    throw new Error("Fund NAV feed configuration is incomplete");
  }
  return {
    GrsProjectId: config.projectId,
    ProjectName: config.projectName,
    ToolId: config.toolId,
    LanguageId: config.languageId,
    LanguageCode: config.languageCode,
    OverrideDocumentCountryCode: null,
    forSaleIn: "",
    FSIexclCT: "",
    UnitHistoryFilters: {
      CitiCode: config.citiCode,
      Universe: config.universe,
      TypeCode: config.typeCode,
      BaseCurrency: config.baseCurrency,
      PriceType: config.priceType,
      TimePeriod: null,
      StartDate: fePrecisionDate(fromDate),
      EndDate: fePrecisionDate(endDate),
    },
  };
}

export function latestFePrecisionNav(history, config = {}) {
  const latest = history?.points?.at(-1);
  if (!latest) {
    throw new Error("FE Precision returned no latest fund NAV");
  }
  return {
    symbol: config.citiCode || history.symbol || "",
    sourcePrice: latest.sourcePrice,
    sourceCurrency: latest.sourceCurrency,
    asOf: `${latest.date}T00:00:00.000Z`,
    valuationDate: latest.date,
    exchange: "",
    provider: "BNY FE Precision NAV",
    sourceUrl: config.sourceUrl || "",
    securityType: "fund",
    instrumentType: "fund",
    valuationType: "nav",
  };
}

export async function fetchFePrecisionHistory(config, fromDate, options = {}) {
  const request = fePrecisionRequest(
    config,
    fromDate,
    options.endDate || new Date(),
  );
  const url = new URL(config.historyUrl);
  url.searchParams.set("jsonString", JSON.stringify(request));
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("Fetch is unavailable for the FE Precision NAV feed");
  }
  const userAgent = options.userAgent || USER_AGENT;
  let lastError;
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      const response = await fetchImpl(url, {
        headers: {
          "User-Agent": userAgent,
          "Accept": "application/json",
        },
        signal: AbortSignal.timeout(options.timeoutMs || 30_000),
      });
      if (!response.ok) {
        throw new Error(
          `BNY FE Precision returned HTTP ${response.status} for ${config.citiCode}`,
        );
      }
      const history = extractFePrecisionHistory(await response.json());
      return {
        ...history,
        provider: config.provider || "bny-fe-precision",
        symbol: config.citiCode,
        sourceUrl: config.sourceUrl || "",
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
