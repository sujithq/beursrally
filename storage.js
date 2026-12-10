(function attachPortfolioStorage(root) {
  "use strict";

  const DB_NAME = "folio-local-portfolio";
  const DB_VERSION = 1;
  const STORE_NAME = "snapshots";
  const SNAPSHOT_KEY = "portfolio";
  const INSTRUMENT_CATALOG_KEY = "runtime-instrument-catalog";
  const MARKET_CACHE_KEY = "runtime-market-cache";
  const LOCAL_KEY = "folio-local-portfolio:v1";
  const LOCAL_INSTRUMENT_CATALOG_KEY = `${LOCAL_KEY}:instrument-catalog`;
  const LOCAL_MARKET_CACHE_KEY = `${LOCAL_KEY}:market-cache`;
  const STORAGE_TIMEOUT_MS = 3000;

  class LocalPortfolioStorage {
    constructor() {
      this.mode = "";
      this.warning = "";
      this.database = null;
    }

    async init() {
      try {
        this.database = await this.openIndexedDb();
        const snapshot = await this.readFromIndexedDb();
        this.mode = "IndexedDB";
        this.warning = "";
        return snapshot;
      } catch (indexedDbError) {
        try {
          const snapshot = this.readFromLocalStorage();
          this.mode = "localStorage fallback";
          this.warning = [
            "IndexedDB was unavailable, so this browser is using localStorage.",
            "Keep regular JSON backups because browser cleanup can remove local data.",
          ].join(" ");
          this.database = null;
          return snapshot;
        } catch (localStorageError) {
          this.mode = "unavailable";
          this.warning = "Local persistence is unavailable. No changes will be saved until storage is restored.";
          throw new Error(
            `No writable browser storage is available. IndexedDB: ${indexedDbError.message}. ` +
            `localStorage: ${localStorageError.message}`,
          );
        }
      }
    }

    async save(snapshot) {
      if (this.mode === "IndexedDB") {
        await this.writeToIndexedDb(snapshot);
        return;
      }
      if (this.mode === "localStorage fallback") {
        this.writeToLocalStorage(snapshot);
        return;
      }
      throw new Error("Browser storage is unavailable. Export a JSON backup before closing the app.");
    }

    async loadRuntimeData() {
      if (this.mode === "IndexedDB") {
        const [instrumentCatalog, marketCache] = await Promise.all([
          this.readAuxiliaryFromIndexedDb(INSTRUMENT_CATALOG_KEY),
          this.readAuxiliaryFromIndexedDb(MARKET_CACHE_KEY),
        ]);
        return {
          instrumentCatalog: instrumentCatalog || null,
          marketCache: marketCache || null,
        };
      }
      if (this.mode === "localStorage fallback") {
        return {
          instrumentCatalog: this.readAuxiliaryFromLocalStorage(
            LOCAL_INSTRUMENT_CATALOG_KEY,
          ),
          marketCache: this.readAuxiliaryFromLocalStorage(LOCAL_MARKET_CACHE_KEY),
        };
      }
      throw new Error("Browser storage is unavailable. Runtime instrument data cannot be loaded.");
    }

    async saveRuntimeData(instrumentCatalog, marketCache) {
      if (this.mode === "IndexedDB") {
        await this.writeAuxiliaryToIndexedDb([
          [INSTRUMENT_CATALOG_KEY, instrumentCatalog],
          [MARKET_CACHE_KEY, marketCache],
        ]);
        return;
      }
      if (this.mode === "localStorage fallback") {
        this.writeAuxiliaryToLocalStorage(LOCAL_INSTRUMENT_CATALOG_KEY, instrumentCatalog);
        this.writeAuxiliaryToLocalStorage(LOCAL_MARKET_CACHE_KEY, marketCache);
        return;
      }
      throw new Error("Browser storage is unavailable. Runtime instrument data was not saved.");
    }

    openIndexedDb() {
      if (!("indexedDB" in root)) {
        return Promise.reject(new Error("IndexedDB is not supported."));
      }

      return new Promise((resolve, reject) => {
        let settled = false;
        const request = root.indexedDB.open(DB_NAME, DB_VERSION);
        const timer = root.setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          reject(new Error("IndexedDB did not respond in time."));
        }, STORAGE_TIMEOUT_MS);
        const fail = (error) => {
          if (settled) {
            return;
          }
          settled = true;
          root.clearTimeout(timer);
          reject(error);
        };
        request.onupgradeneeded = () => {
          const database = request.result;
          if (!database.objectStoreNames.contains(STORE_NAME)) {
            database.createObjectStore(STORE_NAME);
          }
        };
        request.onsuccess = () => {
          if (settled) {
            request.result.close();
            return;
          }
          settled = true;
          root.clearTimeout(timer);
          resolve(request.result);
        };
        request.onerror = () => fail(request.error || new Error("IndexedDB could not be opened."));
        request.onblocked = () => fail(new Error("IndexedDB is blocked by another tab."));
      });
    }

    readFromIndexedDb() {
      return new Promise((resolve, reject) => {
        let settled = false;
        const transaction = this.database.transaction(STORE_NAME, "readonly");
        const request = transaction.objectStore(STORE_NAME).get(SNAPSHOT_KEY);
        const timer = root.setTimeout(() => {
          if (settled) {
            return;
          }
          settled = true;
          reject(new Error("IndexedDB did not finish reading in time."));
        }, STORAGE_TIMEOUT_MS);
        request.onsuccess = () => {
          if (settled) {
            return;
          }
          settled = true;
          root.clearTimeout(timer);
          resolve(request.result || null);
        };
        request.onerror = () => {
          if (settled) {
            return;
          }
          settled = true;
          root.clearTimeout(timer);
          reject(request.error || new Error("IndexedDB could not be read."));
        };
      });
    }

    writeToIndexedDb(snapshot) {
      return new Promise((resolve, reject) => {
        const transaction = this.database.transaction(STORE_NAME, "readwrite");
        transaction.objectStore(STORE_NAME).put(snapshot, SNAPSHOT_KEY);
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(
          transaction.error || new Error("IndexedDB could not save the portfolio."),
        );
        transaction.onabort = () => reject(
          transaction.error || new Error("The IndexedDB save was aborted."),
        );
      });
    }

    readAuxiliaryFromIndexedDb(key) {
      return new Promise((resolve, reject) => {
        const request = this.database.transaction(STORE_NAME, "readonly").objectStore(
          STORE_NAME,
        ).get(key);
        request.onsuccess = () => resolve(request.result || null);
        request.onerror = () => reject(
          request.error || new Error(`Runtime storage record ${key} could not be read.`),
        );
      });
    }

    writeAuxiliaryToIndexedDb(records) {
      return new Promise((resolve, reject) => {
        const transaction = this.database.transaction(STORE_NAME, "readwrite");
        const store = transaction.objectStore(STORE_NAME);
        for (const [key, value] of records) {
          store.put(value, key);
        }
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(
          transaction.error || new Error("Runtime instrument data could not be saved."),
        );
        transaction.onabort = () => reject(
          transaction.error || new Error("Runtime instrument data save was aborted."),
        );
      });
    }

    readAuxiliaryFromLocalStorage(key) {
      const raw = root.localStorage.getItem(key);
      return raw ? JSON.parse(raw) : null;
    }

    writeAuxiliaryToLocalStorage(key, value) {
      try {
        root.localStorage.setItem(key, JSON.stringify(value));
      } catch (error) {
        throw new Error(`Runtime instrument data could not be cached locally: ${error.message}`);
      }
    }

    readFromLocalStorage() {
      const probeKey = `${LOCAL_KEY}:probe`;
      root.localStorage.setItem(probeKey, "1");
      root.localStorage.removeItem(probeKey);
      const raw = root.localStorage.getItem(LOCAL_KEY);
      return raw ? JSON.parse(raw) : null;
    }

    writeToLocalStorage(snapshot) {
      try {
        root.localStorage.setItem(LOCAL_KEY, JSON.stringify(snapshot));
      } catch (error) {
        throw new Error(`localStorage could not save the portfolio: ${error.message}`);
      }
    }
  }

  root.LocalPortfolioStorage = LocalPortfolioStorage;
})(typeof globalThis !== "undefined" ? globalThis : this);
