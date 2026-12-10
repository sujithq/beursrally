(function startKeystoneApp() {
  "use strict";

  const Logic = window.PortfolioLogic;
  const STORAGE_VERSION = 1;
  const BACKUP_FORMAT = "keystone-portfolio-backup";
  const APP_BUILD_VERSION = "20261210-holding-dialog-scroll";
  const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
  const QUOTE_REFRESH_OPTIONS = [5, 10, 30, 60];
  const DEFAULT_QUOTE_REFRESH_MINUTES = 5;
  const QUOTE_CHANGE_EPSILON = 1e-8;
  const HOLDING_SORT_KEYS = ["instrument", "shares", "average", "capital", "quote", "return"];
  let quoteRefreshTimer = null;
  let lastMarketHistoryFetch = 0;

  const app = {
    storage: new window.LocalPortfolioStorage(),
    portfolio: {
      version: STORAGE_VERSION,
      transactions: [],
      quotes: {},
      preferences: {
        dashboardCurrency: "EUR",
        quoteRefreshMinutes: DEFAULT_QUOTE_REFRESH_MINUTES,
        holdingSortKey: "capital",
        holdingSortDirection: "desc",
      },
      quoteHistory: {
        checkedAt: null,
        quotes: {},
      },
      updatedAt: null,
    },
    currentView: "dashboard",
    selectedCurrency: "EUR",
    holdingSort: {
      key: "capital",
      direction: "desc",
    },
    editingTransactionId: null,
    pendingTransaction: null,
    pendingDuplicateMatches: [],
    pendingDeleteId: null,
    activeHoldingKey: null,
    importPlan: null,
    highlightedTransactionId: null,
    storageMessage: "",
    publishedQuotes: {},
    marketHistory: {
      generatedAt: null,
      series: {},
      errors: [],
      status: "idle",
    },
    quoteFeed: {
      status: "loading",
      checkedAt: null,
      lastPolledAt: null,
      sourceCount: 0,
      staleCount: 0,
      errorCount: 0,
      message: "",
    },
  };

  const $ = (id) => document.getElementById(id);

  function uid() {
    if (window.crypto && typeof window.crypto.randomUUID === "function") {
      return window.crypto.randomUUID();
    }
    return `tx-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  }

  function escapeHtml(value) {
    return String(value == null ? "" : value).replace(/[&<>"']/g, (character) => ({
      "&": "&amp;",
      "<": "&lt;",
      ">": "&gt;",
      "\"": "&quot;",
      "'": "&#39;",
    })[character]);
  }

  function formatMoney(value, currency, options = {}) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) {
      return "—";
    }
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency,
        minimumFractionDigits: options.minimumFractionDigits ?? 2,
        maximumFractionDigits: options.maximumFractionDigits ?? 2,
      }).format(amount);
    } catch {
      return `${currency} ${amount.toLocaleString(undefined, {
        minimumFractionDigits: 2,
        maximumFractionDigits: options.maximumFractionDigits ?? 2,
      })}`;
    }
  }

  function formatSignedMoney(value, currency) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) {
      return "—";
    }
    return `${amount >= 0 ? "+" : ""}${formatMoney(amount, currency)}`;
  }

  function formatPrice(value, currency) {
    return formatMoney(value, currency, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 6,
    });
  }

  function formatHoldingPrice(value, currency) {
    return formatMoney(value, currency, {
      minimumFractionDigits: 2,
      maximumFractionDigits: 4,
    });
  }

  function formatNumber(value, maximumFractionDigits = 8) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      return "—";
    }
    return new Intl.NumberFormat(undefined, {
      maximumFractionDigits,
    }).format(number);
  }

  function formatCompactMoney(value, currency) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) {
      return "—";
    }
    try {
      return new Intl.NumberFormat(undefined, {
        style: "currency",
        currency,
        notation: "compact",
        maximumFractionDigits: 1,
      }).format(amount);
    } catch {
      return `${currency} ${formatNumber(amount, 1)}`;
    }
  }

  function formatDateTime(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "Unknown date";
    }
    return new Intl.DateTimeFormat(undefined, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  }

  function formatDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "—";
    }
    return new Intl.DateTimeFormat(undefined, {
      day: "2-digit",
      month: "short",
      year: "numeric",
    }).format(date);
  }

  function formatShortDate(value) {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "—";
    }
    return new Intl.DateTimeFormat(undefined, {
      day: "2-digit",
      month: "short",
    }).format(date);
  }

  function initials(value) {
    const words = Logic.cleanText(value).split(/\s+/).filter(Boolean);
    return words.slice(0, 2).map((word) => word[0].toUpperCase()).join("") || "?";
  }

  function capitalize(value) {
    const text = Logic.cleanText(value);
    return text ? `${text[0].toUpperCase()}${text.slice(1)}` : "";
  }

  function toDateTimeLocalValue(value) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "";
    }
    const pad = (number) => String(number).padStart(2, "0");
    return [
      date.getFullYear(),
      "-",
      pad(date.getMonth() + 1),
      "-",
      pad(date.getDate()),
      "T",
      pad(date.getHours()),
      ":",
      pad(date.getMinutes()),
      ":",
      pad(date.getSeconds()),
    ].join("");
  }

  function allHoldings() {
    const effectiveQuotes = { ...app.publishedQuotes };
    for (const [key, quote] of Object.entries(app.portfolio.quotes)) {
      if (!effectiveQuotes[key] || quote.source === "user") {
        effectiveQuotes[key] = quote;
      }
    }
    return Logic.calculateHoldings(app.portfolio.transactions, effectiveQuotes);
  }

  function transactionById(id) {
    return app.portfolio.transactions.find((transaction) => transaction.id === id);
  }

  function normalizeLoadedTransaction(raw, index) {
    const candidate = {
      id: Logic.cleanText(raw.id) || uid(),
      company: Logic.cleanText(raw.company),
      ticker: Logic.normalizeTicker(raw.ticker),
      isin: Logic.normalizeIsin(raw.isin),
      executedAt: raw.executedAt,
      side: Logic.cleanText(raw.side).toLowerCase(),
      status: Logic.cleanText(raw.status).toLowerCase(),
      quantity: raw.quantity,
      unitPrice: raw.unitPrice,
      fees: raw.fees,
      currency: Logic.normalizeCurrency(raw.currency),
      settlementCurrency: raw.settlementCurrency,
      feesCurrency: raw.feesCurrency,
      source: raw.source === "example" ? "example" : "user",
      createdAt: raw.createdAt || new Date().toISOString(),
      updatedAt: raw.updatedAt || null,
    };
    const validation = Logic.validateTransaction(candidate, {
      allowFutureExecuted: true,
    });
    if (!validation.valid) {
      const firstError = Object.values(validation.errors)[0];
      throw new Error(`Transaction ${index + 1} is invalid: ${firstError}`);
    }
    return { ...candidate, ...validation.normalized };
  }

  function normalizeLoadedPortfolio(raw) {
    if (!raw || typeof raw !== "object") {
      return {
        version: STORAGE_VERSION,
        transactions: [],
        quotes: {},
        preferences: {
          dashboardCurrency: "EUR",
          quoteRefreshMinutes: DEFAULT_QUOTE_REFRESH_MINUTES,
          holdingSortKey: "capital",
          holdingSortDirection: "desc",
        },
        quoteHistory: {
          checkedAt: null,
          quotes: {},
        },
        updatedAt: null,
      };
    }

    const transactions = Array.isArray(raw.transactions)
      ? raw.transactions.map(normalizeLoadedTransaction)
      : [];
    const quotes = {};
    const quoteHistory = {};

    if (raw.quotes && typeof raw.quotes === "object" && !Array.isArray(raw.quotes)) {
      for (const [key, rawQuote] of Object.entries(raw.quotes)) {
        const price = Number(rawQuote && rawQuote.price);
        if (Number.isFinite(price) && price > 0 && Logic.cleanText(key)) {
          quotes[key] = {
            ...rawQuote,
            key,
            price,
            currency: Logic.normalizeCurrency(rawQuote.currency),
            source: rawQuote.source === "example" ? "example" : "user",
            updatedAt: rawQuote.updatedAt || new Date().toISOString(),
          };
        }
      }
    }

    const rawHistory = raw.quoteHistory && raw.quoteHistory.quotes;
    if (rawHistory && typeof rawHistory === "object" && !Array.isArray(rawHistory)) {
      for (const [key, rawHistoryQuote] of Object.entries(rawHistory)) {
        const price = Number(rawHistoryQuote && rawHistoryQuote.price);
        const currency = Logic.normalizeCurrency(rawHistoryQuote && rawHistoryQuote.currency);
        if (Number.isFinite(price) && price > 0 && key && /^[A-Z]{3}$/.test(currency)) {
          const previousPrice = Number(rawHistoryQuote.previousPrice);
          quoteHistory[key] = {
            ...rawHistoryQuote,
            key,
            price,
            previousPrice: Number.isFinite(previousPrice) && previousPrice > 0
              ? previousPrice
              : price,
            previousAt: rawHistoryQuote.previousAt || rawHistoryQuote.asOf || null,
            direction: [-1, 0, 1].includes(Number(rawHistoryQuote.direction))
              ? Number(rawHistoryQuote.direction)
              : 0,
            currency,
          };
        }
      }
    }

    const configuredRefresh = Number(raw.preferences && raw.preferences.quoteRefreshMinutes);
    const configuredSortKey = raw.preferences && raw.preferences.holdingSortKey;
    const configuredSortDirection = raw.preferences && raw.preferences.holdingSortDirection;
    return {
      version: STORAGE_VERSION,
      transactions,
      quotes,
      preferences: {
        dashboardCurrency: Logic.normalizeCurrency(
          raw.preferences && raw.preferences.dashboardCurrency,
        ) || "EUR",
        quoteRefreshMinutes: QUOTE_REFRESH_OPTIONS.includes(configuredRefresh)
          ? configuredRefresh
          : DEFAULT_QUOTE_REFRESH_MINUTES,
        holdingSortKey: HOLDING_SORT_KEYS.includes(configuredSortKey)
          ? configuredSortKey
          : "capital",
        holdingSortDirection: ["asc", "desc"].includes(configuredSortDirection)
          ? configuredSortDirection
          : "desc",
      },
      quoteHistory: {
        checkedAt: Logic.canonicalDatetime(raw.quoteHistory && raw.quoteHistory.checkedAt) || null,
        quotes: quoteHistory,
      },
      updatedAt: raw.updatedAt || null,
    };
  }

  async function initializeStorage() {
    try {
      const loaded = await app.storage.init();
      app.portfolio = normalizeLoadedPortfolio(loaded);
      app.selectedCurrency = app.portfolio.preferences.dashboardCurrency || "EUR";
      app.holdingSort = {
        key: app.portfolio.preferences.holdingSortKey,
        direction: app.portfolio.preferences.holdingSortDirection,
      };
      app.publishedQuotes = Object.fromEntries(
        Object.values(app.portfolio.quoteHistory.quotes).map((quote) => [
          quote.key,
          {
            ...quote,
            source: "published",
          },
        ]),
      );
      if (Object.keys(app.publishedQuotes).length) {
        app.quoteFeed = {
          ...app.quoteFeed,
          status: "cached",
          checkedAt: app.portfolio.quoteHistory.checkedAt,
          sourceCount: Object.keys(app.publishedQuotes).length,
          staleCount: Object.values(app.publishedQuotes).filter((quote) => quote.stale).length,
          errorCount: 0,
          message: "",
        };
      }
      app.storageMessage = app.storage.warning;
      updateStorageUi("ready");
    } catch (error) {
      app.storageMessage = error.message;
      updateStorageUi("error");
    }
  }

  function normalizePublishedQuote(raw, fallbackCheckedAt) {
    const key = Logic.cleanText(raw && raw.instrumentKey);
    const price = Number(raw && raw.price);
    const currency = Logic.normalizeCurrency(raw && raw.currency);
    if (!key || !Number.isFinite(price) || price <= 0 || !/^[A-Z]{3}$/.test(currency)) {
      return null;
    }
    return {
      ...raw,
      key,
      price,
      currency,
      source: "published",
      stale: raw.stale === true,
      asOf: Logic.canonicalDatetime(raw.asOf) || fallbackCheckedAt,
      updatedAt: Logic.canonicalDatetime(raw.fetchedAt || raw.checkedAt) || fallbackCheckedAt,
    };
  }

  function buildQuoteHistory(quotes, checkedAt) {
    const previous = app.portfolio.quoteHistory?.quotes || {};
    const nextQuotes = {};

    for (const quote of Object.values(quotes)) {
      const prior = previous[quote.key];
      const priceChanged = prior &&
        Math.abs(Number(quote.price) - Number(prior.price)) > QUOTE_CHANGE_EPSILON;
      const newMarketSnapshot = prior && prior.asOf !== quote.asOf;
      let previousPrice = Number(prior?.previousPrice);
      let previousAt = prior?.previousAt || null;
      let direction = Number(prior?.direction) || 0;

      if (!prior || !Number.isFinite(previousPrice) || previousPrice <= 0) {
        previousPrice = quote.price;
        previousAt = quote.asOf;
        direction = 0;
      } else if (priceChanged) {
        previousPrice = Number(prior.price);
        previousAt = prior.asOf || quote.asOf;
        direction = Math.sign(quote.price - previousPrice);
      } else if (newMarketSnapshot) {
        previousPrice = quote.price;
        previousAt = quote.asOf;
        direction = 0;
      }

      nextQuotes[quote.key] = {
        ...quote,
        previousPrice,
        previousAt,
        direction,
      };
    }

    return {
      checkedAt,
      quotes: nextQuotes,
    };
  }

  async function persistQuoteHistory(quoteHistory) {
    const nextPortfolio = {
      ...app.portfolio,
      quoteHistory,
    };
    app.portfolio = nextPortfolio;

    try {
      await app.storage.save(nextPortfolio);
      return true;
    } catch (error) {
      app.storageMessage = `Quote movement could not be cached: ${error.message}`;
      updateStorageUi("error");
      return false;
    }
  }

  function updateQuoteFeedUi() {
    const status = $("quote-feed-status");
    const button = $("refresh-quotes-button");
    const note = $("quote-feed-note");
    if (!status || !button || !note) {
      return;
    }

    const feed = app.quoteFeed;
    button.disabled = feed.status === "loading";
    button.textContent = feed.status === "loading" ? "Checking…" : "Check latest prices";
    const intervalSelect = $("quote-refresh-interval");
    if (intervalSelect) {
      intervalSelect.value = String(
        app.portfolio.preferences.quoteRefreshMinutes || DEFAULT_QUOTE_REFRESH_MINUTES,
      );
      intervalSelect.disabled = feed.status === "loading";
    }
    note.classList.toggle(
      "is-warning",
      ["partial", "unavailable"].includes(feed.status),
    );

    if (feed.status === "loading") {
      status.textContent = "Checking published market quotes…";
      return;
    }
    if (feed.status === "ready") {
      status.textContent = `${feed.sourceCount} published prices; snapshot ${
        formatDateTime(feed.checkedAt)
      }, last checked ${formatDateTime(feed.lastPolledAt)}. Checking every ${
        app.portfolio.preferences.quoteRefreshMinutes
      } min while open.`;
      return;
    }
    if (feed.status === "cached") {
      status.textContent = `${feed.sourceCount} cached prices ready. Checking the latest published snapshot…`;
      return;
    }
    if (feed.status === "partial") {
      status.textContent = `${feed.sourceCount - feed.staleCount} fresh, ${feed.staleCount} stale, ${
        feed.errorCount
      } unavailable. Manual quotes remain available.`;
      return;
    }
    status.textContent = feed.message ||
      "Published prices are unavailable. Manual quote entry remains available.";
  }

  async function refreshPublishedQuotes({ announce = false } = {}) {
    if (window.location.protocol === "file:") {
      app.quoteFeed = {
        ...app.quoteFeed,
        status: "unavailable",
        message: "Scheduled prices are available in the hosted app; manual quotes still work here.",
      };
      updateQuoteFeedUi();
      return false;
    }

    app.quoteFeed.status = "loading";
    app.quoteFeed.message = "";
    updateQuoteFeedUi();

    try {
      const response = await fetch(new URL("quotes.json", document.baseURI), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`Quote feed returned HTTP ${response.status}.`);
      }

      const payload = await response.json();
      if (!Array.isArray(payload.quotes)) {
        throw new Error("Quote feed has an invalid shape.");
      }
      const checkedAt = Logic.canonicalDatetime(payload.checkedAt) || new Date().toISOString();
      const previousCheckedAt = app.quoteFeed.checkedAt;
      const quotes = {};
      for (const raw of payload.quotes) {
        const quote = normalizePublishedQuote(raw, checkedAt);
        if (quote) {
          quotes[quote.key] = quote;
        }
      }
      if (!Object.keys(quotes).length) {
        throw new Error("Quote feed contained no valid prices.");
      }

      app.publishedQuotes = quotes;
      const quoteHistory = buildQuoteHistory(quotes, checkedAt);
      const historySaved = await persistQuoteHistory(quoteHistory);
      app.quoteFeed = {
        status: payload.status === "partial" ? "partial" : "ready",
        checkedAt,
        lastPolledAt: new Date().toISOString(),
        sourceCount: Object.keys(quotes).length,
        staleCount: Object.values(quotes).filter((quote) => quote.stale).length,
        errorCount: Array.isArray(payload.errors) ? payload.errors.length : 0,
        message: historySaved
          ? ""
          : "Fresh prices are shown for this visit, but movement history could not be saved.",
      };
      app.publishedQuotes = Object.fromEntries(
        Object.entries(quoteHistory.quotes).map(([key, quote]) => [
          key,
          {
            ...quote,
            source: "published",
          },
        ]),
      );
      renderAll();
      if (announce) {
        if (previousCheckedAt === checkedAt) {
          showToast(`No newer quote values yet. Last check: ${
            formatDateTime(app.quoteFeed.lastPolledAt)
          }; snapshot: ${formatDateTime(checkedAt)}.`);
        } else {
          showToast(
            app.quoteFeed.status === "partial"
              ? "Quotes refreshed with some stale or unavailable prices."
              : `Refreshed ${app.quoteFeed.sourceCount} published prices.`,
            app.quoteFeed.status === "partial",
          );
        }
      }
      return true;
    } catch (error) {
      const hadPublishedQuotes = Object.keys(app.publishedQuotes).length > 0;
      app.quoteFeed = {
        ...app.quoteFeed,
        status: "unavailable",
        lastPolledAt: new Date().toISOString(),
        message: hadPublishedQuotes
          ? `Refresh failed; showing the last loaded prices. ${error.message}`
          : "Published prices are unavailable right now. Manual quotes still work.",
      };
      updateQuoteFeedUi();
      if (announce) {
        showToast(error.message, true);
      }
      return false;
    }
  }

  async function refreshMarketHistory({ force = false } = {}) {
    if (
      !force &&
      lastMarketHistoryFetch &&
      Date.now() - lastMarketHistoryFetch < 60 * 60 * 1000
    ) {
      return true;
    }
    if (window.location.protocol === "file:") {
      return false;
    }

    lastMarketHistoryFetch = Date.now();
    try {
      const response = await fetch(new URL("market-history.json", document.baseURI), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        throw new Error(`Market history returned HTTP ${response.status}.`);
      }
      const payload = await response.json();
      if (!payload.series || typeof payload.series !== "object") {
        throw new Error("Market history has an invalid shape.");
      }
      app.marketHistory = {
        generatedAt: payload.generatedAt || null,
        series: payload.series,
        errors: Array.isArray(payload.errors) ? payload.errors : [],
        status: payload.status || "complete",
      };
      if (app.currentView === "dashboard") {
        renderDashboard();
      }
      if (app.activeHoldingKey && $("holding-dialog").open) {
        const holding = allHoldings().find((item) => item.key === app.activeHoldingKey);
        if (holding) {
          renderHoldingDialog(holding);
        }
      }
      return true;
    } catch (error) {
      app.marketHistory.status = "unavailable";
      console.warn("Market history unavailable:", error.message);
      return false;
    }
  }

  async function refreshPublishedMarketData({ announce = false } = {}) {
    const [quoteResult] = await Promise.all([
      refreshPublishedQuotes({ announce }),
      refreshMarketHistory({ force: true }),
      checkForAppUpdate(),
    ]);
    return quoteResult;
  }

  async function checkForAppUpdate() {
    if (window.location.protocol === "file:") {
      return false;
    }
    try {
      const response = await fetch(new URL("app-version.json", document.baseURI), {
        cache: "no-store",
        headers: { Accept: "application/json" },
      });
      if (!response.ok) {
        return false;
      }
      const payload = await response.json();
      const availableVersion = Logic.cleanText(payload && payload.version);
      const updateAvailable = Boolean(
        availableVersion &&
        availableVersion !== APP_BUILD_VERSION
      );
      $("app-update-banner").hidden = !updateAvailable;
      if (updateAvailable) {
        $("app-update-summary").textContent =
          "A newer Keystone Portfolio build is available. Reload when no dialog is being edited.";
      }
      return updateAvailable;
    } catch (error) {
      console.warn("App version check unavailable:", error.message);
      return false;
    }
  }

  function reloadLatestApp() {
    const hasOpenDialog = [...document.querySelectorAll("dialog")].some(
      (dialog) => dialog.open,
    );
    if (hasOpenDialog) {
      showToast("Close the open dialog before loading the updated app.", true);
      return;
    }
    window.location.reload();
  }

  function scheduleQuoteRefresh() {
    if (quoteRefreshTimer !== null) {
      window.clearInterval(quoteRefreshTimer);
      quoteRefreshTimer = null;
    }
    const minutes = QUOTE_REFRESH_OPTIONS.includes(
      Number(app.portfolio.preferences.quoteRefreshMinutes),
    )
      ? Number(app.portfolio.preferences.quoteRefreshMinutes)
      : DEFAULT_QUOTE_REFRESH_MINUTES;
    if (window.location.protocol === "file:") {
      return;
    }
    quoteRefreshTimer = window.setInterval(() => {
      void refreshPublishedQuotes();
      void refreshMarketHistory();
      void checkForAppUpdate();
    }, minutes * 60 * 1000);
  }

  async function updateQuoteRefreshInterval(event) {
    const minutes = Number(event.target.value);
    if (!QUOTE_REFRESH_OPTIONS.includes(minutes)) {
      return;
    }
    const previous = app.portfolio.preferences.quoteRefreshMinutes;
    const nextPortfolio = {
      ...app.portfolio,
      preferences: {
        ...app.portfolio.preferences,
        quoteRefreshMinutes: minutes,
      },
    };
    const success = await persistPortfolio(nextPortfolio);
    if (success) {
      scheduleQuoteRefresh();
    } else {
      event.target.value = String(previous);
    }
  }

  function quoteTrendMarkup(holding) {
    const history = app.portfolio.quoteHistory?.quotes?.[holding.key];
    if (!holding.quote || holding.quote.source !== "published" || !history) {
      return "";
    }
    const previousPrice = Number(history.previousPrice);
    const currentPrice = Number(history.price);
    const direction = Number(history.direction) || 0;
    const changePercent = Number.isFinite(previousPrice) && previousPrice > 0
      ? ((currentPrice - previousPrice) / previousPrice) * 100
      : 0;
    const trendClass = direction > 0
      ? "quote-trend-up"
      : direction < 0
        ? "quote-trend-down"
        : "quote-trend-flat";
    const symbol = direction > 0 ? "↑" : direction < 0 ? "↓" : "→";
    const label = direction > 0
      ? "Increased"
      : direction < 0
        ? "Decreased"
        : "Unchanged";
    return `
      <span
        class="quote-trend ${trendClass}"
        title="${escapeHtml(`${label} ${formatNumber(Math.abs(changePercent), 2)}% since the previous distinct quote`)}"
        aria-label="${escapeHtml(`${label} ${formatNumber(Math.abs(changePercent), 2)} percent since the previous distinct quote`)}"
      >${symbol} ${formatNumber(Math.abs(changePercent), 2)}%</span>
    `;
  }

  function updateStorageUi(status) {
    const banner = $("storage-banner");
    const bannerMessage = $("storage-banner-message");
    const storageDot = $("storage-dot");
    const modeLabel = $("storage-mode-label");
    storageDot.classList.toggle("is-ready", status === "ready" && !app.storage.warning);
    storageDot.classList.toggle("is-error", status === "error");
    modeLabel.textContent = app.storage.mode === "IndexedDB"
      ? "Saved with IndexedDB"
      : app.storage.mode === "localStorage fallback"
        ? "Local browser fallback"
        : "Storage needs attention";

    if (app.storageMessage) {
      banner.hidden = false;
      banner.classList.toggle("is-error", status === "error");
      bannerMessage.textContent = app.storageMessage;
    } else {
      banner.hidden = true;
    }
  }

  async function persistPortfolio(nextPortfolio, successMessage) {
    const snapshot = {
      ...nextPortfolio,
      version: STORAGE_VERSION,
      updatedAt: new Date().toISOString(),
      preferences: {
        ...(nextPortfolio.preferences || {}),
        dashboardCurrency: app.selectedCurrency,
      },
      quoteHistory: nextPortfolio.quoteHistory || {
        checkedAt: null,
        quotes: {},
      },
    };

    try {
      await app.storage.save(snapshot);
      app.portfolio = snapshot;
      app.storageMessage = app.storage.warning;
      updateStorageUi("ready");
      renderAll();
      if (successMessage) {
        showToast(successMessage);
      }
      return true;
    } catch (error) {
      app.storageMessage = `${error.message} No visible change was committed.`;
      updateStorageUi("error");
      showToast("The change could not be saved. No portfolio data was changed.", true);
      return false;
    }
  }

  function showToast(message, isError = false) {
    const toast = document.createElement("div");
    toast.className = `toast${isError ? " is-error" : ""}`;
    toast.innerHTML = `
      <svg aria-hidden="true"><use href="#icon-${isError ? "warning" : "check"}"/></svg>
      <span>${escapeHtml(message)}</span>
    `;
    $("toast-region").append(toast);
    window.setTimeout(() => toast.remove(), isError ? 7000 : 4300);
  }

  function setView(view, focusHeading = false) {
    app.currentView = view === "transactions" ? "transactions" : "dashboard";
    $("dashboard-view").hidden = app.currentView !== "dashboard";
    $("transactions-view").hidden = app.currentView !== "transactions";
    $("dashboard-view").classList.toggle("is-active", app.currentView === "dashboard");
    $("transactions-view").classList.toggle("is-active", app.currentView === "transactions");
    document.querySelectorAll("[data-view-target]").forEach((button) => {
      const isActive = button.dataset.viewTarget === app.currentView;
      if (button.classList.contains("nav-item")) {
        button.classList.toggle("is-active", isActive);
        if (isActive) {
          button.setAttribute("aria-current", "page");
        } else {
          button.removeAttribute("aria-current");
        }
      }
    });
    $("page-eyebrow").textContent = app.currentView === "dashboard" ? "Your portfolio" : "Local ledger";
    $("page-title").textContent = app.currentView === "dashboard" ? "Overview" : "Transactions";
    if (app.currentView === "transactions") {
      renderTransactions();
    }
    if (focusHeading) {
      const heading = $(app.currentView === "dashboard" ? "dashboard-heading" : "transactions-heading");
      heading.setAttribute("tabindex", "-1");
      heading.focus({ preventScroll: true });
      heading.addEventListener("blur", () => heading.removeAttribute("tabindex"), { once: true });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  }

  function availableSettlementCurrencies() {
    const currencies = new Set(["EUR"]);
    app.portfolio.transactions.forEach((transaction) => {
      currencies.add(Logic.settlementCurrency(transaction));
    });
    Object.values(app.portfolio.quotes).forEach((quote) => currencies.add(quote.currency));
    return [...currencies].filter(Boolean).sort();
  }

  function availableMarketCurrencies() {
    const currencies = new Set(["EUR"]);
    app.portfolio.transactions.forEach((transaction) => currencies.add(transaction.currency));
    return [...currencies].filter(Boolean).sort();
  }

  function ensureSelectedCurrency(holdings) {
    const available = availableSettlementCurrencies();
    const activeCurrencies = new Set(holdings.map((holding) => holding.currency));
    if (activeCurrencies.has(app.selectedCurrency) || available.length === 0) {
      return;
    }
    if (activeCurrencies.size > 0) {
      app.selectedCurrency = [...activeCurrencies].sort()[0];
    } else if (!available.includes(app.selectedCurrency)) {
      app.selectedCurrency = available[0] || "EUR";
    }
  }

  function renderCurrencyControls() {
    const settlementCurrencies = availableSettlementCurrencies();
    const marketCurrencies = availableMarketCurrencies();
    const dashboardCurrency = $("dashboard-currency");
    dashboardCurrency.innerHTML = settlementCurrencies
      .map((currency) => `<option value="${escapeHtml(currency)}">${escapeHtml(currency)}</option>`)
      .join("");
    dashboardCurrency.value = app.selectedCurrency;

    const transactionCurrency = $("transaction-currency-filter");
    const currentFilter = transactionCurrency.value || "all";
    transactionCurrency.innerHTML = [
      '<option value="all">All currencies</option>',
      ...marketCurrencies.map(
        (currency) => `<option value="${escapeHtml(currency)}">${escapeHtml(currency)}</option>`,
      ),
    ].join("");
    if (marketCurrencies.includes(currentFilter) || currentFilter === "all") {
      transactionCurrency.value = currentFilter;
    }
  }

  function renderDashboard() {
    const holdings = allHoldings();
    ensureSelectedCurrency(holdings);
    renderCurrencyControls();
    const summary = Logic.portfolioSummary(holdings, app.selectedCurrency);
    const currency = app.selectedCurrency;
    const hasMarketValue = summary.pricedCount > 0;
    const automaticQuoteCount = summary.holdings.filter(
      (holding) => holding.quote && holding.quote.source === "published",
    ).length;
    const manualQuoteCount = summary.pricedCount - automaticQuoteCount;

    $("metric-market-value").textContent = hasMarketValue
      ? formatMoney(summary.marketValue, currency)
      : "—";
    $("metric-market-note").textContent = summary.holdingCount === 0
      ? "Add a quote to value your holdings."
      : hasMarketValue
        ? `${summary.pricedCount} of ${summary.holdingCount} positions priced (${automaticQuoteCount} auto, ${manualQuoteCount} manual).`
        : "No current quote has been added.";

    $("metric-invested").textContent = formatMoney(summary.investedCapital, currency);
    $("metric-invested-note").textContent = summary.holdingCount
      ? "Includes remaining purchase fees."
      : "Includes purchase fees.";

    $("metric-return").textContent = hasMarketValue
      ? `${summary.unrealizedGain >= 0 ? "+" : ""}${formatMoney(summary.unrealizedGain, currency)}`
      : "—";
    $("metric-return").classList.toggle("positive", hasMarketValue && summary.unrealizedGain >= 0);
    $("metric-return").classList.toggle("negative", hasMarketValue && summary.unrealizedGain < 0);
    $("metric-return-note").textContent = hasMarketValue
      ? `${summary.unrealizedPercent >= 0 ? "+" : ""}${formatNumber(summary.unrealizedPercent, 2)}% on priced cost.`
      : "Available after adding a quote.";

    $("metric-holdings").textContent = formatNumber(summary.holdingCount, 0);
    $("metric-holdings-note").textContent = `${formatNumber(summary.transactionCount, 0)} executed ${
      summary.transactionCount === 1 ? "transaction" : "transactions"
    }.`;

    renderHoldings(summary.holdings, holdings);
    renderPortfolioHistoryChart(summary);
    renderAllocation(summary);
    renderRecentTransactions();
  }

  function renderPortfolioHistoryChart(summary) {
    const container = $("portfolio-history-chart");
    const asOf = new Date();
    const series = Logic.portfolioDailySeries(
      summary.holdings,
      app.marketHistory.series || {},
      { asOf },
    );
    if (!series.length) {
      container.innerHTML = `
        <div class="chart-no-quote">
          Daily portfolio history will appear after the first market close is available.
        </div>
      `;
      return;
    }

    const latest = series[series.length - 1];
    const coverage = latest.activeHoldings
      ? `${latest.coveredHoldings} of ${latest.activeHoldings} active holdings`
      : "no active holdings";
    const futureCount = Logic.futureExecutedTransactions(
      app.portfolio.transactions,
      asOf,
    ).length;
    const futureNote = futureCount
      ? ` ${futureCount} future-dated executed ${
        futureCount === 1 ? "transaction is" : "transactions are"
      } excluded until its execution time.`
      : "";
    const note = `Portfolio positions are rebuilt from executed transactions by date; holdings enter only after their purchase date. Latest market coverage: ${coverage}.${futureNote} ${
      app.marketHistory.generatedAt
        ? `History generated ${formatDate(app.marketHistory.generatedAt)}.`
        : ""
    }`;
    const notableChange = Logic.notablePortfolioChange(series);
    renderCapitalEvolutionChart(container, series, {
      currency: app.selectedCurrency,
      note,
      ariaLabel: "Portfolio invested capital and market value by day since the first purchase",
      gradientId: "portfolio-market-area",
      marketLabel: "portfolio market value",
      highlightDate: notableChange?.point.date || "",
    });
    renderPortfolioChangeExplanation(container, notableChange, app.selectedCurrency);
  }

  function readableHoldingNames(names) {
    const unique = [...new Set(names.filter(Boolean))];
    if (unique.length <= 1) {
      return unique[0] || "a holding";
    }
    if (unique.length === 2) {
      return `${unique[0]} and ${unique[1]}`;
    }
    return `${unique[0]}, ${unique[1]}, and ${unique.length - 2} more`;
  }

  function renderPortfolioChangeExplanation(container, change, currency) {
    if (!change) {
      return;
    }

    const date = formatDate(change.point.at);
    let explanation = "";
    if (change.kind === "coverage") {
      const holdings = readableHoldingNames(change.point.newlyCoveredHoldings);
      const rest = Math.abs(change.comparableMarketValueChange) < 0.01
        ? "The previously covered holdings were essentially unchanged."
        : `Previously covered holdings moved ${formatSignedMoney(
          change.comparableMarketValueChange,
          currency,
        )}.`;
      explanation = `Market value changed ${formatSignedMoney(
        change.marketValueChange,
        currency,
      )}. ${formatMoney(
        change.coverageAddedValue,
        currency,
      )} from ${holdings} entered the total because history coverage increased from ${
        change.previous.coveredHoldings
      } to ${
        change.point.coveredHoldings
      } holdings. That amount is newly visible data, not a market gain. ${rest}`;
    } else if (change.kind === "transaction") {
      explanation = `Market value changed ${formatSignedMoney(
        change.marketValueChange,
        currency,
      )}, while invested capital changed ${formatSignedMoney(
        change.investedCapitalChange,
        currency,
      )} from executed transactions in ${readableHoldingNames(
        change.point.transactionHoldings,
      )}. This step is cash-flow driven rather than a same-day return.`;
    } else {
      explanation = `Market value changed ${formatSignedMoney(
        change.marketValueChange,
        currency,
      )}, above its recent daily range. Holdings and coverage were unchanged, so this step comes from market-price or FX movement.`;
    }

    container.insertAdjacentHTML("beforeend", `
      <aside class="portfolio-change-note" data-change-kind="${escapeHtml(change.kind)}">
        <span class="portfolio-change-icon" aria-hidden="true">
          <svg><use href="#icon-info"/></svg>
        </span>
        <div>
          <strong>Why the ${escapeHtml(date)} move stands out</strong>
          <p>${escapeHtml(explanation)}</p>
        </div>
      </aside>
    `);
  }

  function sortHoldings(holdings) {
    return Logic.sortHoldings(
      holdings,
      app.holdingSort.key,
      app.holdingSort.direction,
    );
  }

  function holdingSortHeader(key, label, className = "") {
    const active = app.holdingSort.key === key;
    const ariaSort = !active
      ? "none"
      : app.holdingSort.direction === "asc"
        ? "ascending"
        : "descending";
    const indicator = active
      ? app.holdingSort.direction === "asc" ? "↑" : "↓"
      : "↕";
    const nextDirection = active && app.holdingSort.direction === "asc" ? "desc" : "asc";
    return `
      <span role="columnheader" aria-sort="${ariaSort}" class="${className}">
        <button
          class="holding-sort${active ? " is-active" : ""}"
          type="button"
          data-holding-sort="${key}"
          data-next-direction="${key === "instrument" ? nextDirection : (
            active ? nextDirection : "desc"
          )}"
          aria-label="Sort by ${escapeHtml(label)}"
        >
          <span>${escapeHtml(label)}</span>
          <span class="holding-sort-indicator" aria-hidden="true">${indicator}</span>
        </button>
      </span>
    `;
  }

  async function updateHoldingSort(key, direction) {
    if (!HOLDING_SORT_KEYS.includes(key) || !["asc", "desc"].includes(direction)) {
      return;
    }
    app.holdingSort = { key, direction };
    const nextPortfolio = {
      ...app.portfolio,
      preferences: {
        ...app.portfolio.preferences,
        holdingSortKey: key,
        holdingSortDirection: direction,
      },
    };
    renderDashboard();
    await persistPortfolio(nextPortfolio);
  }

  function renderHoldings(holdings, allPositions) {
    const emptyState = $("holdings-empty");
    const list = $("holding-list");
    $("holdings-meta").textContent = `${holdings.length} ${
      holdings.length === 1 ? "instrument" : "instruments"
    }`;
    const sortSelect = $("holding-sort-select");
    if (sortSelect) {
      sortSelect.value = `${app.holdingSort.key}:${app.holdingSort.direction}`;
    }

    if (!holdings.length) {
      emptyState.hidden = false;
      list.hidden = true;
      const hasOtherCurrency = allPositions.some(
        (holding) => holding.currency !== app.selectedCurrency,
      );
      emptyState.querySelector("h4").textContent = hasOtherCurrency
        ? `No open positions in ${app.selectedCurrency}.`
        : "Build your portfolio, privately.";
      emptyState.querySelector("p").textContent = hasOtherCurrency
        ? "Choose another reporting currency to see open holdings."
        : "Add your first executed purchase or preview the screenshot-based sample.";
      return;
    }

    emptyState.hidden = true;
    list.hidden = false;
    const sortedHoldings = sortHoldings(holdings);
    const header = `
      <div class="holding-row is-header" role="row">
        ${holdingSortHeader("instrument", "Instrument")}
        ${holdingSortHeader("shares", "Shares")}
        ${holdingSortHeader("average", "Avg. / break-even")}
        ${holdingSortHeader("capital", "Capital / value")}
        ${holdingSortHeader("quote", "Current quote")}
        ${holdingSortHeader("return", "Return", "holding-sort-return")}
        <span class="sr-only">Action</span>
      </div>
    `;
    const rows = sortedHoldings.map((holding) => {
      const returnClass = holding.unrealizedGain == null
        ? ""
        : holding.unrealizedGain >= 0 ? "positive" : "negative";
      const returnValue = holding.unrealizedGain == null
        ? "—"
        : `${holding.unrealizedGain >= 0 ? "+" : ""}${formatMoney(
          holding.unrealizedGain,
          holding.currency,
        )}`;
      const quoteDate = holding.quote && (holding.quote.asOf || holding.quote.updatedAt);
      const quoteSubtext = !holding.quote
        ? "Set quote"
        : holding.quote.source === "published"
          ? `${holding.quote.stale ? "Auto stale" : "Auto"} · ${formatDate(quoteDate)}`
          : `Manual · ${formatDate(quoteDate)}`;
      const manualQuote = app.portfolio.quotes[holding.key];
      const publishedQuote = app.publishedQuotes[holding.key];
      const canUsePublishedQuote = Boolean(
        manualQuote &&
        manualQuote.source === "user" &&
        publishedQuote
      );
      const marketLabel = holding.marketCurrency &&
        holding.marketCurrency !== holding.currency
        ? `${holding.marketCurrency} market · ${holding.currency}`
        : holding.currency;
      return `
        <article class="holding-row" role="listitem" data-holding-key="${escapeHtml(holding.key)}">
          <div class="holding-identity">
            <span class="instrument-avatar" aria-hidden="true">${escapeHtml(
              initials(holding.company),
            )}</span>
            <span>
              <strong title="${escapeHtml(holding.company)}">${escapeHtml(holding.company)}</strong>
              <small>${escapeHtml(holding.ticker || holding.isin)} · ${escapeHtml(marketLabel)}</small>
            </span>
          </div>
          <div class="holding-cell" data-label="Shares">
            <strong>${formatNumber(holding.shares, 4)}</strong>
            <small>owned</small>
          </div>
          <div class="holding-cell" data-label="Avg. / break-even">
            <strong>${formatHoldingPrice(holding.averageBuyPrice, holding.currency)}</strong>
            <small>All-in ${formatHoldingPrice(holding.breakEven, holding.currency)}</small>
          </div>
          <div class="holding-cell" data-label="Capital / value">
            <strong>${formatMoney(holding.investedCapital, holding.currency)}</strong>
            <small>Value ${holding.currentValue == null
              ? "—"
              : formatMoney(holding.currentValue, holding.currency)}</small>
          </div>
          <div class="holding-cell" data-label="Current quote">
            <strong class="quote-value">
              ${holding.currentQuote == null
                ? "—"
                : formatHoldingPrice(holding.currentQuote, holding.currency)}
              ${quoteTrendMarkup(holding)}
            </strong>
            <small>
              ${escapeHtml(quoteSubtext)}
              ${canUsePublishedQuote ? `
                <button
                  class="inline-quote-action"
                  type="button"
                  data-use-published-quote="${escapeHtml(holding.key)}"
                  aria-label="Use scheduled quote for ${escapeHtml(holding.company)}"
                >Use auto ${escapeHtml(formatHoldingPrice(
                  publishedQuote.price,
                  holding.currency,
                ))}</button>
              ` : ""}
            </small>
          </div>
          <div class="holding-cell holding-return ${returnClass}" data-label="Return">
            <strong class="${returnClass}">${returnValue}</strong>
            <small>${holding.unrealizedPercent == null
              ? "Add quote"
              : `${holding.unrealizedPercent >= 0 ? "+" : ""}${formatNumber(
                holding.unrealizedPercent,
                2,
              )}%`}</small>
          </div>
          <div class="holding-action">
            <button
              class="icon-button"
              type="button"
              data-open-holding="${escapeHtml(holding.key)}"
              aria-label="Open ${escapeHtml(holding.company)} performance"
            >
              <svg aria-hidden="true"><use href="#icon-arrow"/></svg>
            </button>
          </div>
        </article>
      `;
    }).join("");
    list.innerHTML = header + rows;
  }

  function renderAllocation(summary) {
    const container = $("allocation-content");
    const priced = summary.holdings
      .filter((holding) => holding.currentValue != null && holding.currentValue > 0)
      .sort((a, b) => b.currentValue - a.currentValue);
    if (!priced.length) {
      container.innerHTML = `
        <div class="allocation-empty">
          Add manual quotes to see the value mix for ${escapeHtml(app.selectedCurrency)} positions.
        </div>
      `;
      return;
    }

    const total = priced.reduce((sum, holding) => sum + holding.currentValue, 0);
    container.innerHTML = `
      <strong class="allocation-total">
        ${formatMoney(total, app.selectedCurrency)}
        <small>${priced.length} priced ${priced.length === 1 ? "position" : "positions"}</small>
      </strong>
      <div class="allocation-bars">
        ${priced.map((holding) => {
          const percent = total > 0 ? (holding.currentValue / total) * 100 : 0;
          return `
            <div class="allocation-row">
              <div class="allocation-label">
                <span>${escapeHtml(holding.ticker || holding.company)}</span>
                <span>${formatNumber(percent, 1)}%</span>
              </div>
              <div class="allocation-track" aria-hidden="true">
                <div class="allocation-fill" style="width:${Math.max(percent, 1).toFixed(2)}%"></div>
              </div>
            </div>
          `;
        }).join("")}
      </div>
    `;
  }

  function sortedTransactions() {
    return [...app.portfolio.transactions].sort(
      (a, b) => new Date(b.executedAt) - new Date(a.executedAt),
    );
  }

  function renderRecentTransactions() {
    const records = sortedTransactions().slice(0, 4);
    const container = $("recent-transactions");
    if (!records.length) {
      container.innerHTML = `
        <div class="recent-empty">
          Your latest entries will appear here after the first save.
        </div>
      `;
      return;
    }
    container.innerHTML = `
      <div class="recent-list">
        ${records.map((transaction) => {
          const total = Logic.transactionTotal(transaction);
          const settlement = Logic.settlementCurrency(transaction);
          const isFuture = Logic.isFutureExecutedTransaction(transaction);
          return `
            <article class="recent-row">
              <div class="recent-identity">
                <span class="transaction-avatar" aria-hidden="true">${escapeHtml(
                  initials(transaction.company),
                )}</span>
                <span class="transaction-title">
                  <span>
                    <strong>${escapeHtml(transaction.company)}</strong>
                    <small>${escapeHtml(transaction.ticker || transaction.isin)}</small>
                  </span>
                </span>
              </div>
              <span class="recent-cell">
                <strong>${formatDateTime(transaction.executedAt)}</strong>
                ${capitalize(transaction.side)}${isFuture ? " · Review future date" : ""}
              </span>
              <span class="recent-cell">
                <strong>${formatNumber(transaction.quantity)} × ${formatPrice(
                  transaction.unitPrice,
                  settlement,
                )}</strong>
                Market ${escapeHtml(transaction.currency)} · Fees ${formatMoney(
                  transaction.fees,
                  Logic.feesCurrency(transaction),
                )}
              </span>
              <span class="recent-cell">
                <strong>${formatMoney(total.cash, settlement)}</strong>
                ${transaction.side === "sell" ? "Net proceeds" : "Cash total"}
              </span>
            </article>
          `;
        }).join("")}
      </div>
    `;
  }

  function transactionMatchesFilters(transaction) {
    const query = Logic.cleanText($("transaction-search").value).toLocaleLowerCase();
    const side = $("transaction-side-filter").value;
    const status = $("transaction-status-filter").value;
    const currency = $("transaction-currency-filter").value;
    const haystack = [
      transaction.company,
      transaction.ticker,
      transaction.isin,
    ].join(" ").toLocaleLowerCase();
    return (!query || haystack.includes(query)) &&
      (side === "all" || transaction.side === side) &&
      (status === "all" || transaction.status === status) &&
      (currency === "all" || transaction.currency === currency);
  }

  function renderTransactions() {
    const records = sortedTransactions();
    const filtered = records.filter(transactionMatchesFilters);
    $("transaction-results-summary").textContent = `Showing ${filtered.length} of ${records.length} ${
      records.length === 1 ? "transaction" : "transactions"
    }.`;
    const container = $("transaction-list");

    if (!filtered.length) {
      container.innerHTML = `
        <div class="transaction-empty">
          <div>
            <strong>${records.length ? "No matching transactions" : "No transactions yet"}</strong>
            <p class="section-copy">${records.length
              ? "Adjust the filters or clear the search."
              : "Add an entry or load the removable example set."}</p>
          </div>
        </div>
      `;
      return;
    }

    container.innerHTML = `
      <div class="transaction-list">
        ${filtered.map((transaction) => {
          const total = Logic.transactionTotal(transaction);
          const settlement = Logic.settlementCurrency(transaction);
          const isFuture = Logic.isFutureExecutedTransaction(transaction);
          const isHighlighted = transaction.id === app.highlightedTransactionId;
          const sourceBadge = transaction.source === "example"
            ? '<span class="source-badge">Example</span>'
            : "";
          return `
            <article
              class="transaction-row${isHighlighted ? " is-highlighted" : ""}"
              data-transaction-id="${escapeHtml(transaction.id)}"
            >
              <div class="transaction-title">
                <span class="transaction-avatar" aria-hidden="true">${escapeHtml(
                  initials(transaction.company),
                )}</span>
                <span>
                  <strong title="${escapeHtml(transaction.company)}">${escapeHtml(
                    transaction.company,
                  )}</strong>
                  <small>${escapeHtml(
                    [transaction.ticker, transaction.isin].filter(Boolean).join(" · "),
                  )}</small>
                  <span class="transaction-meta">
                    <span class="side-badge side-${escapeHtml(transaction.side)}">${capitalize(
                      transaction.side,
                    )}</span>
                    ${isFuture ? '<span class="data-quality-badge">Future date</span>' : ""}
                    <span class="status-badge status-${escapeHtml(transaction.status)}">${capitalize(
                      transaction.status,
                    )}</span>
                    ${sourceBadge}
                  </span>
                </span>
              </div>
              <div class="transaction-date">${escapeHtml(formatDateTime(transaction.executedAt))}</div>
              <div class="transaction-amount">
                <strong>${formatNumber(transaction.quantity)} × ${formatPrice(
                  transaction.unitPrice,
                  settlement,
                )}</strong>
                <small>Market ${escapeHtml(transaction.currency)} · Fees ${formatMoney(
                  transaction.fees,
                  Logic.feesCurrency(transaction),
                )}</small>
              </div>
              <div class="transaction-amount">
                <strong>${formatMoney(total.cash, settlement)}</strong>
                <small>${transaction.side === "sell" ? "Net proceeds" : "Transaction total"}</small>
              </div>
              <div class="transaction-actions">
                <button
                  class="icon-button"
                  type="button"
                  data-edit-transaction="${escapeHtml(transaction.id)}"
                  aria-label="Edit ${escapeHtml(transaction.company)} transaction"
                >
                  <svg aria-hidden="true"><use href="#icon-edit"/></svg>
                </button>
                <button
                  class="icon-button delete-action"
                  type="button"
                  data-delete-transaction="${escapeHtml(transaction.id)}"
                  aria-label="Delete ${escapeHtml(transaction.company)} transaction"
                >
                  <svg aria-hidden="true"><use href="#icon-trash"/></svg>
                </button>
              </div>
            </article>
          `;
        }).join("")}
      </div>
    `;
  }

  function renderDataQualityWarnings() {
    const futureTransactions = Logic.futureExecutedTransactions(
      app.portfolio.transactions,
      new Date(),
    );
    const banner = $("data-quality-banner");
    banner.hidden = futureTransactions.length === 0;
    if (!futureTransactions.length) {
      $("data-quality-list").replaceChildren();
      return;
    }

    $("data-quality-heading").textContent = futureTransactions.length === 1
      ? "1 future-dated executed transaction"
      : `${futureTransactions.length} future-dated executed transactions`;
    $("data-quality-summary").textContent =
      "The original records are preserved, but they do not enter capital history before their execution time. Review the date or status.";
    $("data-quality-list").innerHTML = futureTransactions.map((transaction) => `
      <div class="data-quality-item">
        <span>
          <strong>${escapeHtml(transaction.company)}</strong>
          <small>${escapeHtml(formatDateTime(transaction.executedAt))} · ${escapeHtml(
            transaction.ticker || transaction.isin,
          )}</small>
        </span>
        <button
          class="button button-secondary button-compact"
          type="button"
          data-quality-edit-transaction="${escapeHtml(transaction.id)}"
        >Edit</button>
      </div>
    `).join("");
  }

  function renderAll() {
    const previousCurrency = app.selectedCurrency;
    renderDashboard();
    if (app.selectedCurrency !== previousCurrency) {
      app.portfolio.preferences.dashboardCurrency = app.selectedCurrency;
    }
    renderTransactions();
    $("nav-transaction-count").textContent = String(app.portfolio.transactions.length);
    const hasExamples = app.portfolio.transactions.some(
      (transaction) => transaction.source === "example",
    ) || Object.values(app.portfolio.quotes).some((quote) => quote.source === "example");
    $("remove-example-button").hidden = !hasExamples;
    renderDataQualityWarnings();
    updateQuoteFeedUi();
  }

  function clearTransactionErrors() {
    $("transaction-error-summary").hidden = true;
    $("transaction-error-summary").textContent = "";
    document.querySelectorAll("[data-error-for]").forEach((element) => {
      element.textContent = "";
    });
    $("transaction-form").querySelectorAll("[aria-invalid]").forEach((element) => {
      element.removeAttribute("aria-invalid");
      element.removeAttribute("aria-describedby");
    });
  }

  function showTransactionErrors(errors) {
    clearTransactionErrors();
    const summary = $("transaction-error-summary");
    summary.textContent = `Please fix ${Object.keys(errors).length} ${
      Object.keys(errors).length === 1 ? "field" : "fields"
    } before saving.`;
    summary.hidden = false;
    for (const [fieldName, message] of Object.entries(errors)) {
      document.querySelectorAll(`[data-error-for="${fieldName}"]`).forEach((element) => {
        element.textContent = message;
      });
      const input = $("transaction-form").elements.namedItem(fieldName);
      if (input) {
        const controls = input instanceof RadioNodeList ? [...input] : [input];
        controls.forEach((control) => {
          control.setAttribute("aria-invalid", "true");
          const errorElement = document.querySelector(`[data-error-for="${fieldName}"]`);
          if (errorElement) {
            if (!errorElement.id) {
              errorElement.id = `transaction-error-${fieldName}`;
            }
            control.setAttribute("aria-describedby", errorElement.id);
          }
        });
      }
    }
    if (errors.identifier) {
      ["transaction-ticker", "transaction-isin"].forEach((id) => {
        $(id).setAttribute("aria-invalid", "true");
      });
    }
    summary.scrollIntoView({ block: "nearest" });
  }

  function openTransactionDialog(transactionId = null) {
    app.editingTransactionId = transactionId;
    app.pendingTransaction = null;
    clearTransactionErrors();
    const existing = transactionId ? transactionById(transactionId) : null;
    const form = $("transaction-form");
    form.reset();
    $("transaction-dialog-eyebrow").textContent = existing ? "Edit entry" : "New entry";
    $("transaction-dialog-title").textContent = existing
      ? "Edit transaction"
      : "Add transaction";
    $("save-transaction-button").textContent = existing
      ? "Save changes"
      : "Save transaction";

    form.elements.company.value = existing ? existing.company : "";
    form.elements.ticker.value = existing ? existing.ticker : "";
    form.elements.isin.value = existing ? existing.isin : "";
    form.elements.executedAt.value = toDateTimeLocalValue(
      existing ? existing.executedAt : new Date(),
    );
    form.elements.side.value = existing ? existing.side : "buy";
    form.elements.status.value = existing ? existing.status : "executed";
    form.elements.quantity.value = existing ? existing.quantity : "";
    form.elements.unitPrice.value = existing ? existing.unitPrice : "";
    const transactionCurrency = existing ? existing.currency : app.selectedCurrency || "EUR";
    const currencySelect = form.elements.currency;
    if (![...currencySelect.options].some((option) => option.value === transactionCurrency)) {
      currencySelect.add(new Option(transactionCurrency, transactionCurrency));
    }
    currencySelect.value = transactionCurrency;
    form.elements.fees.value = existing ? existing.fees : "0";
    updateComputedTotal();
    updateInstrumentResolution();
    if (!$("transaction-dialog").open) {
      $("transaction-dialog").showModal();
    }
    window.setTimeout(() => form.elements.company.focus(), 0);
  }

  function readTransactionForm() {
    const form = $("transaction-form");
    const existing = app.editingTransactionId
      ? transactionById(app.editingTransactionId)
      : null;
    return {
      id: existing ? existing.id : uid(),
      company: form.elements.company.value,
      ticker: form.elements.ticker.value,
      isin: form.elements.isin.value,
      executedAt: form.elements.executedAt.value,
      side: form.elements.side.value,
      status: form.elements.status.value,
      quantity: form.elements.quantity.value,
      unitPrice: form.elements.unitPrice.value,
      fees: form.elements.fees.value,
      currency: form.elements.currency.value,
      settlementCurrency: "EUR",
      feesCurrency: "EUR",
      source: "user",
      createdAt: existing ? existing.createdAt : new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
  }

  function updateComputedTotal() {
    const form = $("transaction-form");
    const quantity = Number(form.elements.quantity.value);
    const price = Number(form.elements.unitPrice.value);
    const fees = Number(form.elements.fees.value);
    const side = form.elements.side.value;
    const currency = "EUR";
    const marketCurrency = form.elements.currency.value || "EUR";
    if ([quantity, price, fees].every(Number.isFinite) && quantity >= 0 && price >= 0 && fees >= 0) {
      const cash = side === "sell" ? quantity * price - fees : quantity * price + fees;
      $("computed-transaction-total").textContent = formatMoney(cash, currency);
      $("total-calculation").textContent = `${formatNumber(quantity)} × ${formatPrice(
        price,
        currency,
      )} ${side === "sell" ? "− EUR fees" : "+ EUR fees"} · ${escapeHtml(marketCurrency)} market`;
    } else {
      $("computed-transaction-total").textContent = formatMoney(0, currency);
      $("total-calculation").textContent = "Enter quantity, unit price, and fees.";
    }
  }

  function updateInstrumentResolution({ apply = false } = {}) {
    const panel = $("transaction-instrument-resolution");
    const form = $("transaction-form");
    const resolution = Logic.resolveInstrument({
      isin: form.elements.isin.value,
      ticker: form.elements.ticker.value,
    });
    if (!resolution) {
      panel.hidden = true;
      panel.textContent = "";
      panel.classList.remove("is-warning");
      return;
    }

    if (apply && !resolution.conflict) {
      form.elements.company.value = resolution.company;
      form.elements.ticker.value = resolution.ticker;
      form.elements.isin.value = resolution.isin;
      form.elements.currency.value = resolution.marketCurrency;
      updateComputedTotal();
    }

    const selectedCurrency = Logic.normalizeCurrency(form.elements.currency.value);
    const mismatch = selectedCurrency && selectedCurrency !== resolution.marketCurrency;
    panel.hidden = false;
    panel.classList.toggle("is-warning", Boolean(resolution.conflict || mismatch));
    if (resolution.conflict) {
      panel.textContent = "The entered ticker and ISIN identify different instruments. Correct one identifier before saving.";
      return;
    }
    if (mismatch) {
      panel.textContent = `${resolution.company} is quoted in ${resolution.marketCurrency}, not ${selectedCurrency}. Choose ${resolution.marketCurrency}; the broker's EUR unit cost and fees stay unchanged.`;
      return;
    }
    panel.textContent = `Resolved as ${resolution.company} · ${resolution.ticker} · ${resolution.isin} · ${resolution.marketCurrency} market quote.`;
  }

  async function saveTransactionCandidate(candidate) {
    const transactions = app.editingTransactionId
      ? app.portfolio.transactions.map((record) => (
        record.id === app.editingTransactionId ? candidate : record
      ))
      : [...app.portfolio.transactions, candidate];
    const success = await persistPortfolio({
      ...app.portfolio,
      transactions,
    }, app.editingTransactionId ? "Transaction updated." : "Transaction saved.");
    if (success) {
      $("duplicate-dialog").close();
      $("transaction-dialog").close();
      app.pendingTransaction = null;
      app.pendingDuplicateMatches = [];
      app.editingTransactionId = null;
    }
    return success;
  }

  async function handleTransactionSubmit(event) {
    event.preventDefault();
    const rawCandidate = readTransactionForm();
    const validation = Logic.validateTransaction(rawCandidate);
    const submissionIssues = {
      ...validation.errors,
      ...validation.warnings,
    };
    if (Object.keys(submissionIssues).length) {
      showTransactionErrors(submissionIssues);
      return;
    }

    const candidate = { ...rawCandidate, ...validation.normalized };
    const nextTransactions = app.editingTransactionId
      ? app.portfolio.transactions.map((record) => (
        record.id === app.editingTransactionId ? candidate : record
      ))
      : [...app.portfolio.transactions, candidate];
    const sequence = Logic.validatePositionSequence(nextTransactions);
    if (!sequence.valid) {
      showTransactionErrors({ quantity: sequence.message });
      return;
    }

    clearTransactionErrors();
    const exact = Logic.findExactDuplicates(
      candidate,
      app.portfolio.transactions,
      app.editingTransactionId,
    );
    if (exact.length) {
      openDuplicateDialog(candidate, exact, false);
      return;
    }

    const identifierConflicts = Logic.findIdentifierConflicts(
      candidate,
      app.portfolio.transactions,
      app.editingTransactionId,
    );
    if (identifierConflicts.length) {
      openIdentifierConflictDialog(candidate, identifierConflicts);
      return;
    }

    const near = Logic.findNearDuplicates(
      candidate,
      app.portfolio.transactions,
      app.editingTransactionId,
    );
    if (near.length) {
      openDuplicateDialog(candidate, near, true);
      return;
    }

    await saveTransactionCandidate(candidate);
  }

  function openDuplicateDialog(candidate, matches, isNear) {
    app.pendingTransaction = candidate;
    app.pendingDuplicateMatches = matches;
    $("duplicate-dialog-eyebrow").textContent = isNear
      ? "Likely near-duplicate"
      : "Exact duplicate blocked";
    $("duplicate-dialog-title").textContent = isNear
      ? "This looks similar to an existing entry"
      : "This transaction already exists";
    $("duplicate-dialog-message").textContent = isNear
      ? "The instrument, side, market currency, date, and EUR settlement amounts are close. Review the matching record before deciding."
      : "The normalized instrument, execution time, side, quantity, EUR unit cost, EUR fees, and market currency exactly match this record.";
    $("duplicate-records").innerHTML = matches.map((record) => {
      const total = Logic.transactionTotal(record);
      const settlement = Logic.settlementCurrency(record);
      return `
        <article class="duplicate-record">
          <div>
            <strong>${escapeHtml(record.company)}</strong>
            <p>${escapeHtml(
              [record.ticker, record.isin].filter(Boolean).join(" · "),
            )}</p>
            <small>${escapeHtml(formatDateTime(record.executedAt))} · ${formatNumber(
              record.quantity,
            )} × ${formatPrice(record.unitPrice, settlement)} · ${capitalize(record.side)} · ${
              escapeHtml(record.currency)
            } market</small>
          </div>
          <strong class="record-total">${formatMoney(total.cash, settlement)}</strong>
          <small>Fees ${formatMoney(record.fees, Logic.feesCurrency(record))} · ${capitalize(record.status)}</small>
        </article>
      `;
    }).join("");
    $("duplicate-dialog-footnote").textContent = isNear
      ? "Save anyway only if this is a genuinely separate trade. The override is one-time for this entry."
      : "Exact duplicates cannot be saved. Company spelling and status are not part of the fingerprint.";
    $("override-duplicate-button").hidden = !isNear;
    if (!$("duplicate-dialog").open) {
      $("duplicate-dialog").showModal();
    }
  }

  function openIdentifierConflictDialog(candidate, matches) {
    openDuplicateDialog(candidate, matches, false);
    $("duplicate-dialog-eyebrow").textContent = "Identifier conflict blocked";
    $("duplicate-dialog-title").textContent = "This ISIN already belongs to another instrument";
    $("duplicate-dialog-message").textContent = "The entered ISIN is already attached to a materially different company name. Correct the ISIN or company before saving.";
    $("duplicate-dialog-footnote").textContent = "Identifier conflicts are not imported or saved because they would merge unrelated holdings.";
  }

  async function overrideNearDuplicate() {
    if (!app.pendingTransaction) {
      return;
    }
    $("override-duplicate-button").disabled = true;
    await saveTransactionCandidate(app.pendingTransaction);
    $("override-duplicate-button").disabled = false;
  }

  function reviewMatchingTransaction() {
    const match = app.pendingDuplicateMatches[0];
    $("duplicate-dialog").close();
    $("transaction-dialog").close();
    if (!match) {
      return;
    }
    app.highlightedTransactionId = match.id;
    $("transaction-search").value = match.ticker || match.isin || match.company;
    $("transaction-side-filter").value = "all";
    $("transaction-status-filter").value = "all";
    $("transaction-currency-filter").value = "all";
    setView("transactions");
    window.setTimeout(() => {
      const row = document.querySelector(`[data-transaction-id="${CSS.escape(match.id)}"]`);
      if (row) {
        row.scrollIntoView({ behavior: "smooth", block: "center" });
        row.setAttribute("tabindex", "-1");
        row.focus({ preventScroll: true });
      }
    }, 80);
    window.setTimeout(() => {
      app.highlightedTransactionId = null;
      renderTransactions();
    }, 5000);
  }

  function openHoldingDialog(key) {
    const holding = allHoldings().find((item) => item.key === key);
    if (!holding) {
      showToast("That holding is no longer open.", true);
      return;
    }
    app.activeHoldingKey = key;
    renderHoldingDialog(holding);
    if (!$("holding-dialog").open) {
      $("holding-dialog").showModal();
    }
  }

  function renderHoldingDialog(holding) {
    $("holding-dialog-title").textContent = holding.company;
    $("holding-dialog-eyebrow").textContent = holding.ticker || "Holding detail";
    $("holding-dialog-subtitle").textContent = [
      holding.isin,
      holding.ticker,
      holding.currency,
      `${holding.transactionCount} transaction${holding.transactionCount === 1 ? "" : "s"}`,
    ].filter(Boolean).join(" · ");
    $("quote-currency-label").textContent = holding.currency;
    $("holding-quote").value = holding.currentQuote == null ? "" : String(holding.currentQuote);
    $("quote-error").textContent = "";
    $("holding-quote").removeAttribute("aria-invalid");
    const manualQuote = app.portfolio.quotes[holding.key];
    const publishedQuote = app.publishedQuotes[holding.key];
    const canUsePublishedQuote = Boolean(
      publishedQuote && manualQuote && manualQuote.source === "user"
    );
    $("use-published-quote-button").hidden = !canUsePublishedQuote;
    $("use-published-quote-button").textContent = canUsePublishedQuote
      ? `Use scheduled quote ${formatHoldingPrice(publishedQuote.price, holding.currency)}`
      : "Use scheduled quote";

    const unrealizedValue = holding.unrealizedGain == null
      ? "—"
      : `${holding.unrealizedGain >= 0 ? "+" : ""}${formatMoney(
        holding.unrealizedGain,
        holding.currency,
      )}`;
    const unrealizedClass = holding.unrealizedGain == null
      ? ""
      : holding.unrealizedGain >= 0 ? "positive" : "negative";
    const stats = [
      ["Shares owned", formatNumber(holding.shares), "Current open quantity"],
      ["Weighted avg. buy", formatPrice(holding.averageBuyPrice, holding.currency), "Excludes fees"],
      ["All-in break-even", formatPrice(holding.breakEven, holding.currency), "Includes buy fees"],
      ["Invested capital", formatMoney(holding.investedCapital, holding.currency), "Remaining cost basis"],
      ["Current quote", holding.currentQuote == null
        ? "—"
        : formatPrice(holding.currentQuote, holding.currency), holding.quote
        ? (holding.quote.source === "published"
          ? `${holding.quote.stale ? "Stale auto quote" : "Published quote"} · ${formatDate(
            holding.quote.asOf || holding.quote.updatedAt,
          )}`
          : `Manual override${canUsePublishedQuote
            ? ` · scheduled ${formatHoldingPrice(
              publishedQuote.price,
              holding.currency,
            )} available`
            : ""}`)
        : "No quote"],
      ["Current value", holding.currentValue == null
        ? "—"
        : formatMoney(holding.currentValue, holding.currency), "Shares × quote"],
      ["Unrealized P/L", unrealizedValue, holding.unrealizedPercent == null
        ? "Add a quote"
        : `${holding.unrealizedPercent >= 0 ? "+" : ""}${formatNumber(
          holding.unrealizedPercent,
          2,
        )}%`],
      ["Activity", formatNumber(holding.transactionCount, 0), "Executed records"],
    ];
    $("holding-detail-stats").innerHTML = stats.map(([label, value, note], index) => `
      <div class="detail-stat">
        <span>${escapeHtml(label)}</span>
        <strong${index === 6 && unrealizedClass ? ` class="${unrealizedClass}"` : ""}>${escapeHtml(
          value,
        )}</strong>
        <small>${escapeHtml(note)}</small>
      </div>
    `).join("");
    renderHoldingChart(holding);
  }

  function chartPointPath(points, key, xFor, yFor) {
    return points.map((point, index) => (
      `${index === 0 ? "M" : "L"}${xFor(index).toFixed(2)},${yFor(point[key]).toFixed(2)}`
    )).join(" ");
  }

  function sampleChartSeries(points, maximum = 240) {
    if (points.length <= maximum) {
      return points;
    }
    const indexes = new Set();
    for (let index = 0; index < maximum; index += 1) {
      indexes.add(Math.round((index / (maximum - 1)) * (points.length - 1)));
    }
    return [...indexes].sort((a, b) => a - b).map((index) => points[index]);
  }

  function renderCapitalEvolutionChart(container, rawPoints, options) {
    const points = sampleChartSeries(rawPoints);
    const currency = options.currency;
    const gradientId = options.gradientId || "capital-market-area";
    if (!points.length) {
      container.innerHTML = `
        ${options.note ? `<p class="import-note">${escapeHtml(options.note)}</p>` : ""}
        <div class="chart-no-quote">No current executed transactions to chart.</div>
      `;
      return;
    }

    const width = 760;
    const height = 280;
    const padding = { top: 18, right: 18, bottom: 42, left: 66 };
    const plotWidth = width - padding.left - padding.right;
    const plotHeight = height - padding.top - padding.bottom;
    const allValues = points.flatMap((point) => (
      point.marketValue == null
        ? [point.investedCapital]
        : [point.investedCapital, point.marketValue]
    )).filter(Number.isFinite);
    const maxValue = Math.max(...allValues, 1);
    const yMax = maxValue * 1.12;
    const timestamps = points.map((point) => new Date(point.at).getTime());
    const minimumTime = Math.min(...timestamps);
    const maximumTime = Math.max(...timestamps);
    const timeSpan = maximumTime - minimumTime;
    const xFor = (index) => points.length === 1 || !Number.isFinite(timeSpan) || timeSpan <= 0
      ? padding.left + plotWidth / 2
      : padding.left + ((timestamps[index] - minimumTime) / timeSpan) * plotWidth;
    const yFor = (value) => padding.top + plotHeight - (Number(value) / yMax) * plotHeight;
    const investedPath = chartPointPath(points, "investedCapital", xFor, yFor);
    const hasMarketSeries = points.some((point) => Number.isFinite(point.marketValue));
    const marketPath = hasMarketSeries
      ? chartPointPath(points, "marketValue", xFor, yFor)
      : "";
    const marketArea = hasMarketSeries
      ? `${marketPath} L${xFor(points.length - 1)},${padding.top + plotHeight} L${xFor(0)},${
          padding.top + plotHeight
        } Z`
      : "";

    const grid = Array.from({ length: 5 }, (_, index) => {
      const value = (yMax / 4) * index;
      const y = yFor(value);
      return `
        <line class="chart-grid" x1="${padding.left}" y1="${y}" x2="${
          width - padding.right
        }" y2="${y}"/>
        <text class="chart-axis-label" x="${padding.left - 10}" y="${y + 4}" text-anchor="end">${escapeHtml(
          formatCompactMoney(value, currency),
        )}</text>
      `;
    }).join("");

    const midpoint = minimumTime + timeSpan / 2;
    const middleIndex = points.reduce((closest, point, index) => (
      Math.abs(timestamps[index] - midpoint) < Math.abs(timestamps[closest] - midpoint)
        ? index
        : closest
    ), 0);
    const labelIndexes = [...new Set([0, middleIndex, points.length - 1])]
      .filter((index) => index >= 0);
    const labels = labelIndexes.map((index) => `
      <text
        class="chart-axis-label"
        x="${xFor(index)}"
        y="${height - 14}"
        text-anchor="${index === 0 ? "start" : index === points.length - 1 ? "end" : "middle"}"
      >${escapeHtml(formatShortDate(points[index].at))}</text>
    `).join("");

    const investedPoints = points.map((point, index) => `
      <circle
        class="chart-point-invested"
        cx="${xFor(index)}"
        cy="${yFor(point.investedCapital)}"
        r="4"
      ><title>${escapeHtml(`${formatDateTime(point.at)}: invested ${formatMoney(
        point.investedCapital,
        currency,
      )}`)}</title></circle>
    `).join("");

    const marketPoints = hasMarketSeries ? points.map((point, index) => `
      <circle
        class="chart-point-market${
          point.date === options.highlightDate ? " is-material-move" : ""
        }"
        cx="${xFor(index)}"
        cy="${yFor(point.marketValue)}"
        r="${point.date === options.highlightDate ? 6 : 4}"
      ><title>${escapeHtml(`${formatDateTime(point.at)}: ${options.marketLabel || "market value"} ${formatMoney(
        point.marketValue,
        currency,
      )}`)}</title></circle>
    `).join("") : "";

    container.innerHTML = `
      ${options.note ? `<p class="import-note">${escapeHtml(options.note)}</p>` : ""}
      <svg
        viewBox="0 0 ${width} ${height}"
        role="img"
        aria-label="${escapeHtml(options.ariaLabel || "Invested capital and market value")}"
      >
        <defs>
          <linearGradient id="${gradientId}" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stop-color="#d9ef73" stop-opacity="0.28"/>
            <stop offset="1" stop-color="#d9ef73" stop-opacity="0.02"/>
          </linearGradient>
        </defs>
        ${grid}
        ${marketArea ? `<path class="chart-area-market" style="fill:url(#${gradientId})" d="${marketArea}"/>` : ""}
        <path class="chart-line-invested" d="${investedPath}"/>
        ${marketPath ? `<path class="chart-line-market" d="${marketPath}"/>` : ""}
        ${investedPoints}
        ${marketPoints}
        ${labels}
      </svg>
    `;
  }

  function renderHoldingChart(holding) {
    const publishedHistory = app.marketHistory.series?.[holding.key]?.points || [];
    const asOf = new Date();
    const dailyPoints = Logic.holdingDailySeries(holding, publishedHistory, { asOf });
    const usingDailyHistory = dailyPoints.length > 0;
    const points = usingDailyHistory
      ? dailyPoints
      : Logic.holdingTimeline(holding, holding.currentQuote, { asOf });
    const firstPurchaseDate = holding.transactions.length
      ? Logic.canonicalDatetime(holding.transactions[0].executedAt).slice(0, 10)
      : "";
    let note = "";
    if (usingDailyHistory) {
      note = `Daily market closes from ${formatDate(
        `${firstPurchaseDate}T12:00:00.000Z`,
      )}, the first purchase date.`;
      if (dailyPoints[0].date > firstPurchaseDate) {
        note = `Daily market history is available from ${formatDate(
          `${dailyPoints[0].date}T12:00:00.000Z`,
        )}; earlier closes were unavailable.`;
      }
      if (app.marketHistory.generatedAt) {
        note += ` History generated ${formatDate(app.marketHistory.generatedAt)}.`;
      }
    } else if (holding.currentQuote == null) {
      note = "Invested capital is shown below. Daily history is not available for this instrument yet.";
    } else {
      note = "Showing transaction points because daily history has not loaded for this instrument.";
    }
    if (Logic.futureExecutedTransactions(holding.transactions, asOf).length) {
      note = `The recorded execution date starts on ${formatDate(
        firstPurchaseDate,
      )} and is later than now. The position is preserved and quoted, but it is excluded from historical chart points until that execution time.`;
    }

    renderCapitalEvolutionChart($("holding-chart"), points, {
      currency: holding.currency,
      note,
      ariaLabel: usingDailyHistory
        ? "Daily invested capital and market value since the first purchase"
        : "Invested capital and market value over the transaction timeline",
      gradientId: "holding-market-area",
      marketLabel: usingDailyHistory ? "daily close value" : "market value",
    });
  }

  async function saveQuote(event) {
    event.preventDefault();
    const value = Number($("holding-quote").value);
    if (!Number.isFinite(value) || value <= 0) {
      $("quote-error").textContent = "Enter a quote greater than zero.";
      $("holding-quote").setAttribute("aria-invalid", "true");
      $("holding-quote").focus();
      return;
    }
    const holding = allHoldings().find((item) => item.key === app.activeHoldingKey);
    if (!holding) {
      showToast("The holding changed before the quote could be saved.", true);
      return;
    }
    const quote = {
      key: holding.key,
      instrumentId: holding.instrumentId,
      company: holding.company,
      ticker: holding.ticker,
      isin: holding.isin,
      currency: holding.currency,
      price: value,
      source: "user",
      updatedAt: new Date().toISOString(),
    };
    const success = await persistPortfolio({
      ...app.portfolio,
      quotes: { ...app.portfolio.quotes, [holding.key]: quote },
    }, "Current quote saved locally.");
    if (success) {
      const updated = allHoldings().find((item) => item.key === app.activeHoldingKey);
      if (updated) {
        renderHoldingDialog(updated);
      }
    }
  }

  async function restorePublishedQuote(holdingKey) {
    if (!holdingKey || !app.publishedQuotes[holdingKey]) {
      showToast("No scheduled quote is available for this holding.", true);
      return;
    }
    const quotes = { ...app.portfolio.quotes };
    delete quotes[holdingKey];
    const success = await persistPortfolio({
      ...app.portfolio,
      quotes,
    }, "Manual override removed; scheduled quote restored.");
    if (success) {
      const updated = allHoldings().find((item) => item.key === holdingKey);
      if (updated && app.activeHoldingKey === holdingKey && $("holding-dialog").open) {
        renderHoldingDialog(updated);
      }
    }
  }

  async function usePublishedQuote() {
    await restorePublishedQuote(app.activeHoldingKey);
  }

  function requestDeleteTransaction(id) {
    const transaction = transactionById(id);
    if (!transaction) {
      return;
    }
    app.pendingDeleteId = id;
    const total = Logic.transactionTotal(transaction);
    const settlement = Logic.settlementCurrency(transaction);
    $("delete-record-summary").innerHTML = `
      <article class="duplicate-record">
        <div>
          <strong>${escapeHtml(transaction.company)}</strong>
          <p>${escapeHtml(formatDateTime(transaction.executedAt))}</p>
          <small>${formatNumber(transaction.quantity)} × ${formatPrice(
            transaction.unitPrice,
            settlement,
          )} · Fees ${formatMoney(transaction.fees, Logic.feesCurrency(transaction))} · ${
            escapeHtml(transaction.currency)
          } market</small>
        </div>
        <strong class="record-total">${formatMoney(total.cash, settlement)}</strong>
      </article>
    `;
    $("delete-dialog").showModal();
  }

  async function confirmDeleteTransaction() {
    if (!app.pendingDeleteId) {
      return;
    }
    const transactions = app.portfolio.transactions.filter(
      (transaction) => transaction.id !== app.pendingDeleteId,
    );
    const sequence = Logic.validatePositionSequence(transactions);
    if (!sequence.valid) {
      showToast(`This record cannot be deleted because a later sale would exceed available shares. ${sequence.message}`, true);
      return;
    }
    const success = await persistPortfolio({
      ...app.portfolio,
      transactions,
    }, "Transaction deleted.");
    if (success) {
      $("delete-dialog").close();
      app.pendingDeleteId = null;
    }
  }

  function exampleTransactions() {
    const now = new Date().toISOString();
    const base = {
      company: "Akamai Technologies Ord Shs",
      ticker: "AKAM",
      isin: "US00971T1016",
      side: "buy",
      status: "executed",
      currency: "EUR",
      settlementCurrency: "EUR",
      feesCurrency: "EUR",
      source: "example",
      updatedAt: now,
      createdAt: now,
    };
    return [
      {
        ...base,
        id: uid(),
        executedAt: "2026-11-20T15:33:37.000+01:00",
        quantity: 1,
        unitPrice: 83.07,
        fees: 5.29,
      },
      {
        ...base,
        id: uid(),
        executedAt: "2026-11-20T15:50:08.000+01:00",
        quantity: 1,
        unitPrice: 83.67,
        fees: 5.29,
      },
      {
        ...base,
        id: uid(),
        executedAt: "2026-11-23T17:37:10.000+01:00",
        quantity: 59,
        unitPrice: 81.79881356,
        fees: 21.89,
      },
    ];
  }

  async function loadExamples() {
    const examples = exampleTransactions();
    const preExisting = app.portfolio.transactions;
    const transactions = [...app.portfolio.transactions];
    const added = [];
    let exactSkips = 0;
    let nearSkips = 0;

    for (const example of examples) {
      if (Logic.findExactDuplicates(example, preExisting).length) {
        exactSkips += 1;
        continue;
      }
      if (Logic.findNearDuplicates(example, preExisting).length) {
        nearSkips += 1;
        continue;
      }
      transactions.push(example);
      added.push(example);
    }

    if (!added.length) {
      showToast("Example data is already present or overlaps existing entries.", true);
      return;
    }

    const holdingKey = Logic.holdingKey(added[0]);
    const quotes = { ...app.portfolio.quotes };
    if (!quotes[holdingKey]) {
      quotes[holdingKey] = {
        key: holdingKey,
        instrumentId: Logic.instrumentIdentifier(added[0]),
        company: added[0].company,
        ticker: added[0].ticker,
        isin: added[0].isin,
        currency: "EUR",
        price: 84.1,
        source: "example",
        updatedAt: new Date().toISOString(),
      };
    }
    app.selectedCurrency = "EUR";
    const success = await persistPortfolio({
      ...app.portfolio,
      transactions,
      quotes,
    }, `Loaded ${added.length} removable example ${added.length === 1 ? "transaction" : "transactions"}.`);
    if (success && (exactSkips || nearSkips)) {
      showToast(`${exactSkips} exact and ${nearSkips} near matches were skipped.`, true);
    }
  }

  async function removeExamples() {
    const transactions = app.portfolio.transactions.filter(
      (transaction) => transaction.source !== "example",
    );
    const quotes = Object.fromEntries(
      Object.entries(app.portfolio.quotes).filter(([, quote]) => quote.source !== "example"),
    );
    const sequence = Logic.validatePositionSequence(transactions);
    if (!sequence.valid) {
      showToast(`Example data cannot be removed because ${sequence.message.toLowerCase()}`, true);
      return;
    }
    await persistPortfolio({
      ...app.portfolio,
      transactions,
      quotes,
    }, "Example transactions and quote removed.");
  }

  function exportBackup() {
    const payload = {
      format: BACKUP_FORMAT,
      version: STORAGE_VERSION,
      exportedAt: new Date().toISOString(),
      data: {
        transactions: app.portfolio.transactions,
        quotes: Object.values(app.portfolio.quotes),
      },
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `keystone-portfolio-${new Date().toISOString().slice(0, 10)}.json`;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    URL.revokeObjectURL(url);
    showToast("JSON backup exported. Keep it somewhere private.");
  }

  function normalizeImportQuote(raw, index) {
    const price = Number(raw.price);
    const currency = Logic.normalizeCurrency(raw.currency);
    const updatedAt = Logic.canonicalDatetime(raw.updatedAt);
    const identifier = {
      isin: Logic.normalizeIsin(raw.isin),
      ticker: Logic.normalizeTicker(raw.ticker),
    };
    const instrumentId = Logic.instrumentIdentifier(identifier);
    const key = raw.key && raw.key.includes("::")
      ? raw.key
      : `${instrumentId}::${currency}`;
    if (!instrumentId || !/^[A-Z]{3}$/.test(currency) || !Number.isFinite(price) || price <= 0) {
      throw new Error(`Quote ${index + 1} is invalid. Include an instrument, price, and currency.`);
    }
    return {
      key,
      instrumentId,
      company: Logic.cleanText(raw.company),
      ticker: identifier.ticker,
      isin: identifier.isin,
      currency,
      price,
      source: raw.source === "example" ? "example" : "user",
      updatedAt: updatedAt || new Date().toISOString(),
    };
  }

  function prepareImport(payload) {
    const data = payload && payload.data ? payload.data : payload;
    if (!data || (!Array.isArray(data.transactions) && !Array.isArray(data.quotes))) {
      throw new Error("This file is not a Keystone portfolio backup.");
    }
    if (payload.version && Number(payload.version) !== STORAGE_VERSION) {
      throw new Error(`Backup version ${payload.version} is not supported.`);
    }

    const importedTransactions = Array.isArray(data.transactions)
      ? data.transactions.map(normalizeLoadedTransaction).map((transaction) => ({
        ...transaction,
        id: uid(),
        source: transaction.source === "example" ? "example" : "user",
      }))
      : [];
    const importedQuotes = Array.isArray(data.quotes)
      ? data.quotes.map(normalizeImportQuote)
      : Object.entries(data.quotes || {}).map(([key, quote], index) => normalizeImportQuote(
        { ...quote, key },
        index,
      ));

    const comparison = [...app.portfolio.transactions];
    const items = importedTransactions.map((transaction) => {
      const dataQualityWarnings = Logic.isFutureExecutedTransaction(transaction, new Date())
        ? [{
          code: "future-executed",
          message: `Executed on ${formatDateTime(
            transaction.executedAt,
          )}, which is in the future. The original date will be preserved, flagged, and excluded from chart history until then.`,
        }]
        : [];
      const exact = Logic.findExactDuplicates(transaction, comparison);
      if (exact.length) {
        return { transaction, disposition: "exact", matches: exact, dataQualityWarnings };
      }
      const conflicts = Logic.findIdentifierConflicts(transaction, comparison);
      if (conflicts.length) {
        return { transaction, disposition: "conflict", matches: conflicts, dataQualityWarnings };
      }
      const near = Logic.findNearDuplicates(transaction, comparison);
      comparison.push(transaction);
      return {
        transaction,
        disposition: near.length ? "near" : "new",
        matches: near,
        dataQualityWarnings,
      };
    });

    const quoteUpdates = importedQuotes.filter((quote) => {
      const existing = app.portfolio.quotes[quote.key];
      return !existing || new Date(quote.updatedAt) > new Date(existing.updatedAt);
    });

    return {
      items,
      quoteUpdates,
      importedTransactionCount: importedTransactions.length,
      exactCount: items.filter((item) => item.disposition === "exact").length,
      nearCount: items.filter((item) => item.disposition === "near").length,
      newCount: items.filter((item) => item.disposition === "new").length,
      conflictCount: items.filter((item) => item.disposition === "conflict").length,
      dataQualityCount: items.filter((item) => item.dataQualityWarnings.length).length,
    };
  }

  function renderImportPreview() {
    const plan = app.importPlan;
    if (!plan) {
      return;
    }
    const nearOverridden = $("import-override-near").checked;
    const importCount = plan.newCount + (nearOverridden ? plan.nearCount : 0);
    $("import-preview").innerHTML = `
      <div class="import-counts">
        <div class="import-count"><strong>${importCount}</strong><span>To import</span></div>
        <div class="import-count"><strong>${plan.exactCount}</strong><span>Exact duplicates</span></div>
        <div class="import-count"><strong>${plan.nearCount}</strong><span>Likely near-duplicates</span></div>
        <div class="import-count"><strong>${plan.conflictCount}</strong><span>Identifier conflicts</span></div>
        <div class="import-count import-count-warning"><strong>${plan.dataQualityCount}</strong><span>Data-quality warnings</span></div>
      </div>
      <p class="import-note">
        ${plan.quoteUpdates.length} newer ${
          plan.quoteUpdates.length === 1 ? "quote is" : "quotes are"
        } ready to merge. Newer local quotes are preserved.
        Exact duplicates and identifier conflicts are always skipped.
      </p>
      ${plan.nearCount ? `
        <p class="import-note">
          Likely matches are skipped unless you explicitly select the override below.
        </p>
      ` : ""}
      ${plan.conflictCount ? `
        <p class="import-note">
          Identifier conflicts are blocked because their ISIN is already assigned to a materially
          different company. Correct those records before importing.
        </p>
      ` : ""}
      ${plan.dataQualityCount ? `
        <div class="import-quality-warning">
          <strong>Review future-dated executed transactions</strong>
          ${plan.items.filter((item) => item.dataQualityWarnings.length).map((item) => `
            <p><b>${escapeHtml(item.transaction.company)}</b> — ${escapeHtml(
              item.dataQualityWarnings[0].message,
            )}</p>
          `).join("")}
          <p>Imported records are preserved and will be editable from the visible data-quality banner.</p>
        </div>
      ` : ""}
    `;
    $("import-override-row").hidden = plan.nearCount === 0;
    $("confirm-import-button").textContent = `Import ${importCount} ${
      importCount === 1 ? "transaction" : "transactions"
    }`;
    $("confirm-import-button").disabled = importCount === 0 && plan.quoteUpdates.length === 0;
  }

  async function readImportFile(event) {
    const file = event.target.files && event.target.files[0];
    if (!file) {
      return;
    }
    try {
      if (file.size > MAX_IMPORT_BYTES) {
        throw new Error("This backup is larger than 5 MB.");
      }
      const payload = JSON.parse(await file.text());
      app.importPlan = prepareImport(payload);
      $("import-override-near").checked = false;
      renderImportPreview();
      $("import-dialog").showModal();
    } catch (error) {
      showToast(`Import failed: ${error.message}`, true);
    } finally {
      $("backup-file-input").value = "";
    }
  }

  async function confirmImport() {
    if (!app.importPlan) {
      return;
    }
    const plan = app.importPlan;
    const includeNear = $("import-override-near").checked;
    const added = plan.items
      .filter((item) => item.disposition === "new" || (includeNear && item.disposition === "near"))
      .map((item) => item.transaction);
    const addedFutureCount = added.filter(
      (transaction) => Logic.isFutureExecutedTransaction(transaction, new Date()),
    ).length;
    const transactions = [...app.portfolio.transactions, ...added];
    const sequence = Logic.validatePositionSequence(transactions);
    if (!sequence.valid) {
      showToast(`Import blocked: ${sequence.message}`, true);
      return;
    }
    const quotes = { ...app.portfolio.quotes };
    for (const quote of plan.quoteUpdates) {
      quotes[quote.key] = quote;
    }
    const success = await persistPortfolio({
      ...app.portfolio,
      transactions,
      quotes,
    }, `Imported ${added.length} ${
      added.length === 1 ? "transaction" : "transactions"
    } and ${plan.quoteUpdates.length} ${plan.quoteUpdates.length === 1 ? "quote" : "quotes"}.${
      addedFutureCount
        ? ` ${addedFutureCount} future-dated executed ${
          addedFutureCount === 1 ? "record is" : "records are"
        } preserved and flagged for review.`
        : ""
    }`);
    if (success) {
      $("import-dialog").close();
      app.importPlan = null;
    }
  }

  function closeDialog(dialogId) {
    const dialog = $(dialogId);
    if (dialog && dialog.open) {
      dialog.close();
    }
  }

  function clearFilters() {
    $("transaction-search").value = "";
    $("transaction-side-filter").value = "all";
    $("transaction-status-filter").value = "all";
    $("transaction-currency-filter").value = "all";
    renderTransactions();
  }

  function attachEvents() {
    document.querySelectorAll("[data-view-target]").forEach((button) => {
      button.addEventListener("click", () => {
        setView(button.dataset.viewTarget, true);
      });
    });

    document.querySelectorAll("[data-open-transaction]").forEach((button) => {
      button.addEventListener("click", () => openTransactionDialog());
    });
    $("add-transaction-button").addEventListener("click", () => openTransactionDialog());
    $("load-example-button").addEventListener("click", loadExamples);
    $("load-example-inline-button").addEventListener("click", loadExamples);
    $("remove-example-button").addEventListener("click", removeExamples);
    $("reload-app-button").addEventListener("click", reloadLatestApp);
    $("refresh-quotes-button").addEventListener("click", () => {
      void refreshPublishedMarketData({ announce: true });
    });
    $("quote-refresh-interval").addEventListener("change", updateQuoteRefreshInterval);

    $("export-button").addEventListener("click", exportBackup);
    $("import-button").addEventListener("click", () => $("backup-file-input").click());
    $("backup-file-input").addEventListener("change", readImportFile);
    $("retry-storage-button").addEventListener("click", async () => {
      app.storage = new window.LocalPortfolioStorage();
      await initializeStorage();
      renderAll();
    });

    $("dashboard-currency").addEventListener("change", async (event) => {
      const previousCurrency = app.selectedCurrency;
      app.selectedCurrency = event.target.value;
      const success = await persistPortfolio({
        ...app.portfolio,
        preferences: {
          ...app.portfolio.preferences,
          dashboardCurrency: app.selectedCurrency,
        },
      });
      if (!success) {
        app.selectedCurrency = previousCurrency;
        renderDashboard();
      }
    });

    ["transaction-search", "transaction-side-filter", "transaction-status-filter", "transaction-currency-filter"]
      .forEach((id) => {
        const eventName = id === "transaction-search" ? "input" : "change";
        $(id).addEventListener(eventName, renderTransactions);
      });
    $("clear-filters-button").addEventListener("click", clearFilters);

    $("transaction-form").addEventListener("submit", handleTransactionSubmit);
    $("transaction-form").addEventListener("input", (event) => {
      if (["quantity", "unitPrice", "fees", "side", "currency"].includes(event.target.name)) {
        updateComputedTotal();
      }
      if (["isin", "ticker"].includes(event.target.name)) {
        updateInstrumentResolution({ apply: true });
      } else if (event.target.name === "currency") {
        updateInstrumentResolution();
      }
    });
    $("transaction-form").addEventListener("change", (event) => {
      updateComputedTotal();
      if (["isin", "ticker", "currency"].includes(event.target.name)) {
        updateInstrumentResolution();
      }
    });

    document.querySelectorAll("[data-close-dialog]").forEach((button) => {
      button.addEventListener("click", () => closeDialog(button.dataset.closeDialog));
    });
    $("duplicate-cancel-button").addEventListener("click", () => closeDialog("duplicate-dialog"));
    $("override-duplicate-button").addEventListener("click", overrideNearDuplicate);
    $("review-duplicate-button").addEventListener("click", reviewMatchingTransaction);

    $("holding-list").addEventListener("click", (event) => {
      const publishedQuoteButton = event.target.closest("[data-use-published-quote]");
      if (publishedQuoteButton) {
        void restorePublishedQuote(publishedQuoteButton.dataset.usePublishedQuote);
        return;
      }
      const sortButton = event.target.closest("[data-holding-sort]");
      if (sortButton) {
        const key = sortButton.dataset.holdingSort;
        const direction = sortButton.dataset.nextDirection;
        void updateHoldingSort(key, direction);
        window.requestAnimationFrame(() => {
          document.querySelector(`[data-holding-sort="${key}"]`)?.focus();
        });
        return;
      }
      const button = event.target.closest("[data-open-holding]");
      if (button) {
        openHoldingDialog(button.dataset.openHolding);
      }
    });
    $("holding-sort-select").addEventListener("change", (event) => {
      const [key, direction] = event.target.value.split(":");
      void updateHoldingSort(key, direction);
    });
    $("quote-form").addEventListener("submit", saveQuote);
    $("use-published-quote-button").addEventListener("click", usePublishedQuote);
    $("holding-quote").addEventListener("input", () => {
      $("quote-error").textContent = "";
      $("holding-quote").removeAttribute("aria-invalid");
    });

    $("transaction-list").addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-edit-transaction]");
      const deleteButton = event.target.closest("[data-delete-transaction]");
      if (editButton) {
        openTransactionDialog(editButton.dataset.editTransaction);
      }
      if (deleteButton) {
        requestDeleteTransaction(deleteButton.dataset.deleteTransaction);
      }
    });
    $("data-quality-banner").addEventListener("click", (event) => {
      const editButton = event.target.closest("[data-quality-edit-transaction]");
      if (editButton) {
        openTransactionDialog(editButton.dataset.qualityEditTransaction);
      }
    });
    $("confirm-delete-button").addEventListener("click", confirmDeleteTransaction);

    $("import-override-near").addEventListener("change", renderImportPreview);
    $("confirm-import-button").addEventListener("click", confirmImport);

    document.querySelectorAll("dialog").forEach((dialog) => {
      dialog.addEventListener("click", (event) => {
        if (event.target !== dialog) {
          return;
        }
        const rect = dialog.getBoundingClientRect();
        const withinDialog = event.clientX >= rect.left &&
          event.clientX <= rect.right &&
          event.clientY >= rect.top &&
          event.clientY <= rect.bottom;
        if (!withinDialog) {
          dialog.close();
        }
      });
    });
  }

  async function boot() {
    attachEvents();
    await initializeStorage();
    renderAll();
    if (window.location.hash === "#transactions") {
      setView("transactions");
    }
    scheduleQuoteRefresh();
    void refreshPublishedMarketData();
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        void refreshPublishedMarketData();
      }
    });
  }

  document.addEventListener("DOMContentLoaded", boot);
})();
