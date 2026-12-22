// ==UserScript==
// @name         Kleinanzeigen Plus
// @namespace    https://local.kleinanzeigen.enhanced
// @version      1.2.92
// @description  Sortierung, Notizen & PDF auf Anzeigen, Bild-Lupe in Suchergebnissen, Merken-Herz direkt in der Trefferliste, Galerie-Bilder vorab laden, TOP-Anzeigen ausblendbar, Tools-Panel.
// @match        https://www.kleinanzeigen.de/*
// @icon         https://www.kleinanzeigen.de/favicon.ico
// @homepageURL  https://github.com/jxnxtxan/kleinanzeigen-plus
// @supportURL   https://github.com/jxnxtxan/kleinanzeigen-plus/issues
// @updateURL    https://raw.githubusercontent.com/jxnxtxan/kleinanzeigen-plus/main/kleinazeigen-plus.js
// @downloadURL  https://raw.githubusercontent.com/jxnxtxan/kleinanzeigen-plus/main/kleinazeigen-plus.js
// @run-at       document-idle
// @grant        none
// @require      https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js
// @connect      cdnjs.cloudflare.com
// ==/UserScript==

(function () {
  "use strict";

  /* ---------------------------------------------------------------------------
   * Inhaltsübersicht (grobe Orientierung, kein Build-Schritt/Module – zum
   * Auffinden per Suche nach dem jeweils ersten genannten Funktionsnamen):
   *
   * - Settings-Storage & Cache .......... loadSettings / saveSettings
   * - Seiten-/URL-Erkennung .............. isDetailPage / isSearchPage / isWatchlistPage
   * - Sortierung ......................... applyPreferredSort
   * - Notizen & Merklisten-Preis-Logik ... loadNoteForAd / saveWatchlistPriceForAd
   * - Anzeigenseite: DOM-Scraping-Helper . getAdTitleText / parseSellerInfo / getDetailRows
   * - Galerie-URL-Helfer ................. bestUrlFromSrcset / upgradeKleinanzeigenImageUrl
   * - PDF-Export (jsPDF, hand-gelayoutet)  runPdfExport / exportPdfWithJsPdfFallback
   * - Anzeigenseite: Notizen/PDF-Block ... injectAdNotesAndPdf
   * - Bild-Lupe (Lightbox) ............... ensureLightbox / openLightbox
   * - Merkliste: Preis-Badge & Notiz-Karte renderWatchlistPriceBadges / renderNotesOnListingCards
   * - Suchseite: Lupe- & Herz-Buttons .... enhanceSearchCards / enhanceSearchCardsWithWatchlistHeart
   * - TOP-Anzeigen ausblenden ............ applyHideTopAdsStyle
   * - Bild-Vorladen (Anzeigenseite) ...... applyImagePreload
   * - Refresh-Orchestrierung ............. scheduleKaPlusRefresh / applyUiSettingsNow
   * - Settings-Panel (Tools-Button/UI) ... createPanel
   * - Bootstrapping ...................... setupObservers + Aufrufe am Dateiende
   * ------------------------------------------------------------------------- */

  const STORAGE_KEY = "kaEnhancedSettings";
  const NOTES_STORAGE_KEY = "kaPlusNotesV1";
  const WATCHLIST_PRICES_STORAGE_KEY = "kaPlusWatchlistPricesV1";
  const WATCHLIST_PENDING_STORAGE_KEY = "kaPlusPendingWatchlistV1";
  const WATCHLIST_IDS_STORAGE_KEY = "kaPlusKnownWatchlistIdsV1";
  const DEFAULT_SETTINGS = {
    autoSortEnabled: true,
    preferredSort: "Niedrigster Preis",
    adDetailExtrasEnabled: true,
    notesEnabled: true,
    watchlistNotesEnabled: true,
    watchlistPriceSaveEnabled: true,
    watchlistPriceShowEnabled: true,
    watchlistPriceDeleteOnRemove: false,
    watchlistPriceReAddMode: "append",
    watchlistPriceReAddPrompt: true,
    lupeEnabled: true,
    searchWatchlistHeartEnabled: true,
    pdfEnabled: true,
    hideTopAdsEnabled: false,
    imagePreloadEnabled: false,
    imagePreloadCount: 3,
  };
  const IMAGE_PRELOAD_COUNT_MIN = 0; // 0 = alle Bilder
  const IMAGE_PRELOAD_COUNT_MAX = 50;

  function normalizeImagePreloadCount(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return DEFAULT_SETTINGS.imagePreloadCount;
    return Math.min(IMAGE_PRELOAD_COUNT_MAX, Math.max(IMAGE_PRELOAD_COUNT_MIN, n));
  }
  const VALID_SORTS = ["Neueste", "Niedrigster Preis", "Höchster Preis"];
  const SORT_URL_SLUG = {
    Neueste: null,
    "Niedrigster Preis": "preis",
    "Höchster Preis": "teuerste",
  };
  const PDF_IMAGE_MAX = 20;
  const KA_PLUS_JSPDF_CDN_PRIMARY = "https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js";
  const KA_PLUS_JSPDF_CDN_FALLBACK = "https://unpkg.com/jspdf@2.5.1/dist/jspdf.umd.min.js";

  const autoSortedKeysInMemory = new Set();
  let autoSortTimer = null;
  let kaPlusRefreshTimer = null;

  function isDetailPage() {
    return window.location.pathname.startsWith("/s-anzeige/");
  }

  function isProfilePage(pathname = window.location.pathname) {
    return /bestandsliste\.html$/i.test(pathname);
  }

  function isSearchPage() {
    const p = window.location.pathname;
    return p.startsWith("/s-") && !p.startsWith("/s-anzeige/") && !isProfilePage(p);
  }

  function isWatchlistPage() {
    return window.location.pathname.startsWith("/m-merkliste");
  }

  function parseAdIdFromLocation() {
    const seg = window.location.pathname.split("/").filter(Boolean).pop() || "";
    const m = seg.match(/^(\d{6,})/);
    return m ? m[1] : null;
  }

  function parseAdIdFromHref(href) {
    if (!href) return null;
    const absHref = new URL(href, window.location.origin).href;
    const m = absHref.match(/\/s-anzeige\/[^/]*\/(\d{6,})(?:-|$|[/?#])/);
    return m ? m[1] : null;
  }

  function loadNotesMap() {
    try {
      const raw = localStorage.getItem(NOTES_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function saveNotesMap(map) {
    localStorage.setItem(NOTES_STORAGE_KEY, JSON.stringify(map));
  }

  function loadNoteForAd(adId) {
    if (!adId) return "";
    const map = loadNotesMap();
    return typeof map[adId] === "string" ? map[adId] : "";
  }

  function persistNoteForAd(adId, text) {
    if (!adId) return;
    const map = loadNotesMap();
    if (text) map[adId] = text;
    else delete map[adId];
    saveNotesMap(map);
  }

  function loadPriceMap() {
    try {
      const raw = localStorage.getItem(WATCHLIST_PRICES_STORAGE_KEY);
      if (!raw) return {};
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : {};
    } catch {
      return {};
    }
  }

  function savePriceMap(map) {
    localStorage.setItem(WATCHLIST_PRICES_STORAGE_KEY, JSON.stringify(map));
  }

  function normalizePriceData(raw) {
    if (!raw || typeof raw !== "object") return { entries: [] };
    if (Array.isArray(raw.entries)) {
      const entries = raw.entries
        .filter((e) => e && typeof e.priceCents === "number" && e.savedAt)
        .map((e) => ({
          priceCents: e.priceCents,
          priceText: String(e.priceText || ""),
          savedAt: String(e.savedAt),
        }));
      return { entries };
    }
    return { entries: [] };
  }

  function loadPriceDataForAd(adId) {
    if (!adId) return { entries: [] };
    const map = loadPriceMap();
    return normalizePriceData(map[adId]);
  }

  function getLatestPriceEntry(data) {
    const entries = data?.entries;
    if (!Array.isArray(entries) || !entries.length) return null;
    return entries[entries.length - 1];
  }

  function getFirstPriceEntry(data) {
    const entries = data?.entries;
    if (!Array.isArray(entries) || !entries.length) return null;
    return entries[0];
  }

  function persistPriceEntriesForAd(adId, entries) {
    if (!adId) return;
    const map = loadPriceMap();
    if (entries?.length) map[adId] = { entries };
    else delete map[adId];
    savePriceMap(map);
  }

  function clearPriceForAd(adId) {
    persistPriceEntriesForAd(adId, []);
  }

  function appendPriceEntryForAd(adId, entry) {
    if (!adId || !entry) return;
    const data = loadPriceDataForAd(adId);
    data.entries.push(entry);
    persistPriceEntriesForAd(adId, data.entries);
  }

  function overwritePriceEntryForAd(adId, entry) {
    if (!adId || !entry) return;
    persistPriceEntriesForAd(adId, [entry]);
  }

  /**
   * Lokal bekannter Merkliste-Status je Anzeige (adId -> true), gespeist aus eigenen
   * Aktionen (Herz-Klick, Klick auf den echten Merkliste-Button irgendwo im Dokument).
   * Kein Sync mit dem Server: Anzeigen, die nie in diesem Browser angefasst wurden,
   * gelten bis zur ersten Interaktion als nicht gemerkt.
   */
  function loadKnownWatchlistIds() {
    try {
      const raw = localStorage.getItem(WATCHLIST_IDS_STORAGE_KEY);
      if (!raw) return new Set();
      const parsed = JSON.parse(raw);
      return new Set(Array.isArray(parsed) ? parsed.filter((id) => typeof id === "string") : []);
    } catch {
      return new Set();
    }
  }

  function saveKnownWatchlistIds(set) {
    localStorage.setItem(WATCHLIST_IDS_STORAGE_KEY, JSON.stringify(Array.from(set)));
  }

  function isAdKnownOnWatchlist(adId) {
    if (!adId) return false;
    return loadKnownWatchlistIds().has(adId);
  }

  function markAdKnownOnWatchlist(adId) {
    if (!adId) return;
    const set = loadKnownWatchlistIds();
    if (set.has(adId)) return;
    set.add(adId);
    saveKnownWatchlistIds(set);
  }

  function markAdKnownOffWatchlist(adId) {
    if (!adId) return;
    const set = loadKnownWatchlistIds();
    if (!set.has(adId)) return;
    set.delete(adId);
    saveKnownWatchlistIds(set);
  }

  /**
   * In-Memory-Cache für loadSettings(): wird sehr häufig aufgerufen (u. a. im globalen
   * MutationObserver-Callback bei jeder DOM-Änderung der Seite), daher lohnt sich das
   * Vermeiden von wiederholtem JSON.parse. Invalidiert durch saveSettings() (dieser Tab)
   * und durch das "storage"-Event (Änderung in einem anderen Tab).
   */
  let settingsCache = null;

  function readSettingsFromStorage() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (!raw) return { ...DEFAULT_SETTINGS };
      const parsed = JSON.parse(raw);
      const preferredSort = VALID_SORTS.includes(parsed.preferredSort)
        ? parsed.preferredSort
        : DEFAULT_SETTINGS.preferredSort;
      return {
        autoSortEnabled: parsed.autoSortEnabled !== false,
        preferredSort,
        adDetailExtrasEnabled: parsed.adDetailExtrasEnabled !== false,
        notesEnabled: parsed.notesEnabled !== false,
        watchlistNotesEnabled: parsed.watchlistNotesEnabled !== false,
        watchlistPriceSaveEnabled: parsed.watchlistPriceSaveEnabled !== false,
        watchlistPriceShowEnabled: parsed.watchlistPriceShowEnabled !== false,
        watchlistPriceDeleteOnRemove: parsed.watchlistPriceDeleteOnRemove === true,
        watchlistPriceReAddMode:
          parsed.watchlistPriceReAddMode === "overwrite" ? "overwrite" : "append",
        watchlistPriceReAddPrompt: parsed.watchlistPriceReAddPrompt !== false,
        lupeEnabled: parsed.lupeEnabled !== false,
        searchWatchlistHeartEnabled: parsed.searchWatchlistHeartEnabled !== false,
        pdfEnabled: parsed.pdfEnabled !== false,
        hideTopAdsEnabled: parsed.hideTopAdsEnabled === true,
        imagePreloadEnabled: parsed.imagePreloadEnabled === true,
        imagePreloadCount: normalizeImagePreloadCount(
          parsed.imagePreloadCount === undefined
            ? DEFAULT_SETTINGS.imagePreloadCount
            : parsed.imagePreloadCount
        ),
      };
    } catch {
      return { ...DEFAULT_SETTINGS };
    }
  }

  function loadSettings() {
    if (!settingsCache) settingsCache = readSettingsFromStorage();
    return { ...settingsCache };
  }

  function saveSettings(next) {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    settingsCache = { ...next };
  }

  window.addEventListener("storage", (ev) => {
    if (ev.key === STORAGE_KEY) settingsCache = null;
    if (ev.key === WATCHLIST_IDS_STORAGE_KEY) refreshSearchWatchlistHeartButtons();
  });

  function normalizeText(value) {
    return String(value || "")
      .toLowerCase()
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  /**
   * Echte Trefferlisten enden auf ein Kategorie-/Ort-Segment wie „k0“, „c216l3331r20“ oder
   * „c216+autos.marke_s:bmw“. Andere /s-…-Seiten (z. B. /s-kategorien.html) liefern mit
   * Sortier-Segment einen 404 und dürfen deshalb nie umgeschrieben werden.
   */
  function isSortableSearchPath(pathname) {
    if (!pathname.startsWith("/s-") || pathname.startsWith("/s-anzeige/")) return false;
    const last = pathname.split("/").filter(Boolean).pop() || "";
    return /^(?:[kclr]\d+)+(?:(?:\+|%2B).*)?$/i.test(last);
  }

  function buildSortedPath(pathname, sortName) {
    if (!pathname.startsWith("/s-")) return null;
    if (pathname.startsWith("/s-anzeige/")) return null;

    if (!isSortableSearchPath(pathname)) {
      if (/^\/s-sortierung:[^/]+\//.test(pathname)) {
        return pathname.replace(/^\/s-sortierung:[^/]+\//, "/s-");
      }
      return null;
    }

    const slug = SORT_URL_SLUG[sortName];
    const hasLeadingSortSegment = /^\/s-sortierung:[^/]+\/.+/.test(pathname);
    const hasInnerSortSegment = /\/sortierung:[^/]+\//.test(pathname);

    if (!slug) {
      let nextPath = pathname;
      if (hasLeadingSortSegment) {
        nextPath = nextPath.replace(/^\/s-sortierung:[^/]+\//, "/s-");
      }
      if (hasInnerSortSegment) {
        nextPath = nextPath.replace(/\/sortierung:[^/]+\//g, "/");
      }
      return nextPath;
    }

    if (hasLeadingSortSegment) {
      const nextPath = pathname.replace(/^\/s-sortierung:[^/]+/, `/s-sortierung:${slug}`);
      return nextPath;
    }

    if (hasInnerSortSegment) {
      const nextPath = pathname.replace(/\/sortierung:[^/]+\//g, `/sortierung:${slug}/`);
      return nextPath;
    }

    return pathname.replace(/^\/s-/, `/s-sortierung:${slug}/`);
  }

  function applySortByUrl(sortName) {
    const nextPath = buildSortedPath(window.location.pathname, sortName);
    if (!nextPath || nextPath === window.location.pathname) return false;
    const nextUrl = `${window.location.origin}${nextPath}${window.location.search}${window.location.hash}`;
    window.location.assign(nextUrl);
    return true;
  }

  const AUTO_SORTED_KEYS_STORAGE = "ka-plus-auto-sorted-keys";
  const AUTO_SORTED_KEYS_MAX = 200;

  /**
   * Identifiziert "dieselbe Suche" unabhängig von Sortierung und Seite. Beim Blättern ändert
   * kleinanzeigen.de auch die Schreibweise (/s-autos/k0c216 → /s-autos/seite:2/autos/k0c216
   * bzw. …/c216), daher werden doppelte Segmente und ein leeres „k0“ vereinheitlicht.
   */
  function getAutoSortKey() {
    const parts = window.location.pathname
      .replace(/^\/s-/, "/")
      .split("/")
      .filter((part) => part && !/^(?:sortierung|seite):/.test(part))
      .map((part) => part.replace(/^k0(?=[clr]\d)/, ""))
      .filter((part, i, arr) => part !== arr[i - 1]);
    return `${parts.join("/")}${window.location.search}`;
  }

  function loadAutoSortedKeys() {
    try {
      const parsed = JSON.parse(sessionStorage.getItem(AUTO_SORTED_KEYS_STORAGE) || "[]");
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function wasAutoSorted(key) {
    return autoSortedKeysInMemory.has(key) || loadAutoSortedKeys().includes(key);
  }

  function rememberAutoSorted(key) {
    autoSortedKeysInMemory.add(key);
    const keys = loadAutoSortedKeys().filter((k) => k !== key);
    keys.push(key);
    try {
      sessionStorage.setItem(AUTO_SORTED_KEYS_STORAGE, JSON.stringify(keys.slice(-AUTO_SORTED_KEYS_MAX)));
    } catch {
      /* Speicher nicht verfügbar: autoSortedKeysInMemory reicht für diese Seite */
    }
  }

  function isFollowUpResultPage() {
    const m = window.location.pathname.match(/[/-]seite:(\d+)\//);
    return Boolean(m) && Number(m[1]) > 1;
  }

  function applyPreferredSort(force = false) {
    const settings = loadSettings();
    if (!settings.autoSortEnabled) return;

    // Kein Suchergebnis: höchstens ein unzulässiges Sortier-Segment wieder entfernen.
    if (!isSortableSearchPath(window.location.pathname)) {
      applySortByUrl(settings.preferredSort);
      return;
    }

    // Pro Suche nur einmal automatisch sortieren und nie erst beim Blättern, sonst wird
    // eine manuell gewählte Sortierung überschrieben.
    const sortKey = getAutoSortKey();
    if (!force && wasAutoSorted(sortKey)) return;
    rememberAutoSorted(sortKey);
    if (!force && isFollowUpResultPage()) return;
    applySortByUrl(settings.preferredSort);
  }

  function findHeaderAnchor() {
    const meinsButton = Array.from(document.querySelectorAll("button")).find((el) =>
      (el.textContent || "").trim() === "Meins"
    );
    if (meinsButton?.parentElement) return meinsButton.parentElement;

    const meinsByAria = document.querySelector('button[aria-label*="Meins"], button[title*="Meins"]');
    if (meinsByAria?.parentElement) return meinsByAria.parentElement;

    return null;
  }

  function normalizeActionLabelText(el) {
    return (el?.textContent || "").replace(/\s+/g, " ").trim();
  }

  /** Sidebar-Merkliste („hinzufügen“ oder nach Entfernen auch „entfernen“). */
  function isWatchlistActionElement(el) {
    return isWatchlistAddAction(el) || isWatchlistRemoveAction(el);
  }

  function findAdDetailWatchlistButton() {
    const known = document.getElementById("viewad-lnk-watchlist");
    if (known && isWatchlistActionElement(known)) return known;
    return Array.from(document.querySelectorAll("button, a")).find(isWatchlistActionElement);
  }

  function findAnzeigeTeilenButton() {
    return Array.from(document.querySelectorAll("button, a")).find((el) =>
      normalizeActionLabelText(el).includes("Anzeige teilen")
    );
  }

  /**
   * Bevorzugt den stabilen kleinanzeigen.de-Container #viewad-user-actions (enthält Kaufen-/
   * Nachricht-/Merkliste-/Teilen-Buttons) als Anker, direkt danach kommt sonst das Profil.
   * Ohne diesen Container (Markup-Änderung) Fallback auf die alte Heuristik: liegt der Button
   * in einer horizontalen Flex-Zeile, wäre insertAdjacentElement(afterend) ein zweites
   * Spalten-Element – dann Karte unter der ganzen Zeile einfügen (nach dem Row-Container).
   * Cave: diese Heuristik kann bei verschachtelten Layout-Flex-Containern (z. B. der äußere
   * Galerie+Sidebar-Wrapper) zu weit nach oben klettern – daher nur letzter Ausweg.
   */
  function findInsertionAnchorAfterButton(btn) {
    const stableAnchor = btn.closest("#viewad-user-actions");
    if (stableAnchor) return stableAnchor;
    let el = btn.parentElement;
    while (el && el !== document.body) {
      const cs = window.getComputedStyle(el);
      const flexRow =
        (cs.display === "flex" || cs.display === "inline-flex") &&
        (cs.flexDirection === "row" || cs.flexDirection === "row-reverse");
      if (flexRow) return el;
      el = el.parentElement;
    }
    return btn;
  }

  /**
   * Karten-Anker: direkt unter „Anzeige teilen“ (bzw. unter dessen Flex-Zeile).
   * Fallback: nach Merkliste, falls Teilen-Button fehlt.
   */
  function findAdNotesInsertionPoint() {
    const share = findAnzeigeTeilenButton();
    if (share) return { node: findInsertionAnchorAfterButton(share), position: "afterend" };

    const watch = findAdDetailWatchlistButton();
    if (watch) return { node: findInsertionAnchorAfterButton(watch), position: "afterend" };

    return null;
  }

  function escapeHtml(s) {
    return String(s || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function textOr(sel, fallback = "") {
    const el = document.querySelector(sel);
    const t = el?.innerText?.trim();
    return t || fallback;
  }

  function getAdTitleText() {
    return (
      textOr("#viewad-title") ||
      textOr('[itemprop="name"]') ||
      textOr("main h1") ||
      textOr("h1")
    );
  }

  function getAdPriceText() {
    const el =
      document.querySelector("#viewad-price") ||
      document.querySelector('[itemprop="price"]') ||
      document.querySelector("#viewad-main h2");
    if (el) return getCurrentPriceTextFromElement(el);
    return "";
  }

  const EURO_PRICE_PATTERN =
    /(\d{1,3}(?:\.\d{3})*(?:,\d{1,2})?|\d+(?:,\d{1,2})?)\s*(?:€|eur)/gi;
  const WATCHLIST_NOTE_COLLAPSED_HEIGHT_PX = 72;
  const WATCHLIST_NOTE_EXPANDED_HEIGHT_PX = 120;

  function isStruckPriceElement(el) {
    if (!(el instanceof Element)) return false;
    const tag = el.tagName;
    if (tag === "S" || tag === "DEL" || tag === "STRIKE") return true;
    const cls = String(el.className || "").toLowerCase();
    if (/\b(old|strike|struck|crossed|previous|strikethrough|reduced|uvp)\b/.test(cls)) {
      return true;
    }
    if (el.getAttribute("aria-hidden") === "true") return true;
    try {
      const deco = window.getComputedStyle(el).textDecorationLine || "";
      if (deco.includes("line-through")) return true;
    } catch {
      /* ignore */
    }
    return false;
  }

  function getCurrentPriceTextFromElement(el) {
    if (!el) return "";
    const chunks = [];
    const walk = (node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (isStruckPriceElement(node)) return;
        for (const child of node.childNodes) walk(child);
        return;
      }
      if (node.nodeType === Node.TEXT_NODE) {
        const t = String(node.textContent || "").replace(/\s+/g, " ").trim();
        if (t) chunks.push(t);
      }
    };
    walk(el);
    const combined = chunks.join(" ").replace(/\s+/g, " ").trim();
    if (combined) return combined;
    return el.innerText?.replace(/\s+/g, " ").trim() || "";
  }

  function parseEuroPrice(text) {
    const raw = String(text || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!raw) return null;
    // Zahl vor Zusatz: „150 € VB“ ist ein gültiger Preis, nur „VB“/„Zu verschenken“ ohne Betrag nicht.
    const matches = [...raw.matchAll(EURO_PRICE_PATTERN)];
    if (!matches.length) return null;
    const m = matches[matches.length - 1];
    const numPart = m[1].replace(/\./g, "").replace(",", ".");
    const value = Number.parseFloat(numPart);
    if (!Number.isFinite(value) || value < 0) return null;
    const priceCents = Math.round(value * 100);
    return { priceCents, priceText: formatEuroFromCents(priceCents) };
  }

  function formatEuroFromCents(cents) {
    if (typeof cents !== "number" || !Number.isFinite(cents)) return "";
    return `${(cents / 100).toLocaleString("de-DE", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} €`;
  }

  function formatPriceSavedAt(iso) {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    return d.toLocaleString("de-DE", {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  }

  function buildPriceDeltaLabel(savedCents, currentCents) {
    if (typeof savedCents !== "number" || typeof currentCents !== "number") return null;
    const diff = currentCents - savedCents;
    if (diff === 0) return null;
    const abs = formatEuroFromCents(Math.abs(diff));
    if (diff < 0) return { text: `−${abs}`, tone: "down" };
    return { text: `+${abs}`, tone: "up" };
  }

  function isWatchlistAddAction(el) {
    const t = normalizeActionLabelText(el);
    return t.includes("Zur Merkliste") || t.includes("Merkliste hinzufügen");
  }

  function isWatchlistRemoveAction(el) {
    const t = normalizeActionLabelText(el);
    if (t.includes("Von Merkliste") || t.includes("Merkliste entfernen")) return true;
    // Auf der Merkliste selbst heißt der Button je Karte nur „Entfernen“.
    return (
      isWatchlistPage() &&
      t === "Entfernen" &&
      Boolean(el.closest("article, li")?.querySelector('a[href*="/s-anzeige/"]'))
    );
  }

  function getPriceTextFromListingCard(card) {
    if (!card) return "";
    const selectors = [
      '[itemprop="price"]',
      '[class*="price"]',
      '[class*="Price"]',
      '[data-testid*="price"]',
      "p.aditem-main--middle--price-shipping--price",
      ".aditem-main--middle--price",
    ];
    for (const sel of selectors) {
      const el = card.querySelector(sel);
      const t = getCurrentPriceTextFromElement(el);
      if (t && /€|eur/i.test(t)) return t;
    }
    const textNodes = Array.from(card.querySelectorAll("span, p, div, strong")).filter(
      (el) => !isStruckPriceElement(el)
    );
    for (const el of textNodes) {
      const t = getCurrentPriceTextFromElement(el);
      if (t && /^\d/.test(t) && /€|eur/i.test(t)) return t;
    }
    return "";
  }

  function resolveWatchlistContextFromClick(el) {
    if (isDetailPage()) {
      const adId = parseAdIdFromLocation();
      return adId ? { adId, priceText: getAdPriceText() } : null;
    }
    const link =
      el.closest('a[href*="/s-anzeige/"]') ||
      el.closest("article, li")?.querySelector('a[href*="/s-anzeige/"]') ||
      null;
    const cardRoot = link ? findListingCardRoot(link) : el.closest("article, li");
    const cardLink =
      link || cardRoot?.querySelector('a[href*="/s-anzeige/"]') || null;
    const adId = parseAdIdFromHref(cardLink?.getAttribute("href") || "");
    if (!adId) return null;
    return { adId, priceText: getPriceTextFromListingCard(cardRoot || cardLink?.closest("article, li")) };
  }

  /**
   * CSRF-Credentials für /m-merkliste-bearbeiten.html. Klassisch gerenderte Seiten (Anzeige,
   * Merkliste) tragen ein <meta name="_csrf">; auf Astro-gerenderten Suchseiten steckt der
   * Token stattdessen in einem eingebetteten JSON-Blob (window "webContext").
   */
  function getWatchlistCsrfCredentials() {
    const meta = document.querySelector('meta[name="_csrf"]');
    if (meta?.content) {
      const headerMeta = document.querySelector('meta[name="_csrf_header"]');
      return { token: meta.content, header: headerMeta?.content || "X-CSRF-TOKEN" };
    }
    for (const script of document.querySelectorAll("script")) {
      const text = script.textContent;
      if (!text || !text.includes("csrfToken")) continue;
      const m = text.match(/"csrfToken"\s*:\s*"([^"]{8,})"/);
      if (m && m[1]) return { token: m[1], header: "X-CSRF-TOKEN" };
    }
    return null;
  }

  /** action: "store" (hinzufügen) oder "del" (entfernen). */
  async function postWatchlistAction(adId, action) {
    if (!adId) return false;
    const cred = getWatchlistCsrfCredentials();
    if (!cred) return false;
    const headers = {
      "Content-Type": "application/x-www-form-urlencoded; charset=UTF-8",
      "X-Requested-With": "XMLHttpRequest",
    };
    headers[cred.header] = cred.token;
    try {
      const res = await fetch("/m-merkliste-bearbeiten.html", {
        method: "POST",
        headers,
        credentials: "same-origin",
        body: new URLSearchParams({ adId, action }).toString(),
      });
      if (!res.ok) return false;
      const data = await res.json().catch(() => null);
      return data?.status === "OK";
    } catch {
      return false;
    }
  }

  function createPriceEntry(parsed) {
    return {
      priceCents: parsed.priceCents,
      priceText: parsed.priceText,
      savedAt: new Date().toISOString(),
    };
  }

  function showWatchlistPriceConflictDialog(currentText) {
    return new Promise((resolve) => {
      const overlay = document.createElement("div");
      overlay.id = "ka-plus-price-conflict-dialog";
      overlay.innerHTML = `
        <style>
          #ka-plus-price-conflict-dialog {
            position: fixed;
            inset: 0;
            z-index: 2147483646;
            background: rgba(0,0,0,0.45);
            display: flex;
            align-items: center;
            justify-content: center;
            padding: 16px;
            box-sizing: border-box;
          }
          #ka-plus-price-conflict-dialog .ka-plus-price-conflict-box {
            background: #fff;
            border-radius: 12px;
            padding: 16px;
            max-width: 360px;
            width: 100%;
            font-family: Arial, Helvetica, sans-serif;
            box-shadow: 0 10px 30px rgba(0,0,0,0.25);
          }
          #ka-plus-price-conflict-dialog h3 {
            margin: 0 0 8px;
            font-size: 16px;
          }
          #ka-plus-price-conflict-dialog p {
            margin: 0 0 12px;
            font-size: 13px;
            line-height: 1.4;
            color: #333;
          }
          #ka-plus-price-conflict-dialog .ka-plus-price-conflict-actions {
            display: flex;
            flex-direction: column;
            gap: 8px;
          }
          #ka-plus-price-conflict-dialog button {
            border: none;
            border-radius: 999px;
            padding: 10px 12px;
            font-weight: 600;
            cursor: pointer;
          }
          #ka-plus-price-conflict-dialog .ka-plus-price-conflict-append {
            background: #ffc107;
            color: #111;
          }
          #ka-plus-price-conflict-dialog .ka-plus-price-conflict-overwrite {
            background: #e8e8e8;
            color: #111;
          }
          #ka-plus-price-conflict-dialog .ka-plus-price-conflict-cancel {
            background: transparent;
            color: #666;
          }
        </style>
        <div class="ka-plus-price-conflict-box" role="dialog" aria-modal="true" aria-labelledby="ka-plus-price-conflict-title">
          <h3 id="ka-plus-price-conflict-title">Preis bereits gespeichert</h3>
          <p>Es existiert bereits ein gemerkter Preis, der vom aktuellen Preis (${escapeHtml(currentText)}) abweicht. Wie soll gespeichert werden?</p>
          <div class="ka-plus-price-conflict-actions">
            <button type="button" class="ka-plus-price-conflict-append">Verlauf anhängen</button>
            <button type="button" class="ka-plus-price-conflict-overwrite">Überschreiben</button>
            <button type="button" class="ka-plus-price-conflict-cancel">Abbrechen</button>
          </div>
        </div>
      `;
      const close = (result) => {
        overlay.remove();
        resolve(result);
      };
      overlay.querySelector(".ka-plus-price-conflict-append")?.addEventListener("click", () => close("append"));
      overlay.querySelector(".ka-plus-price-conflict-overwrite")?.addEventListener("click", () => close("overwrite"));
      overlay.querySelector(".ka-plus-price-conflict-cancel")?.addEventListener("click", () => close("cancel"));
      overlay.addEventListener("click", (ev) => {
        if (ev.target === overlay) close("cancel");
      });
      document.body.appendChild(overlay);
    });
  }

  async function saveWatchlistPriceForAd(adId, priceText) {
    const parsed = parseEuroPrice(priceText);
    if (!parsed) return false;
    const settings = loadSettings();
    const existing = loadPriceDataForAd(adId);
    const latest = getLatestPriceEntry(existing);
    const entry = createPriceEntry(parsed);

    if (latest && latest.priceCents === parsed.priceCents) return true;

    if (latest && latest.priceCents !== parsed.priceCents) {
      let mode = settings.watchlistPriceReAddMode === "overwrite" ? "overwrite" : "append";
      if (settings.watchlistPriceReAddPrompt !== false) {
        const choice = await showWatchlistPriceConflictDialog(parsed.priceText);
        if (choice === "cancel") return false;
        if (choice === "append" || choice === "overwrite") mode = choice;
      }
      if (mode === "overwrite") overwritePriceEntryForAd(adId, entry);
      else appendPriceEntryForAd(adId, entry);
      return true;
    }

    appendPriceEntryForAd(adId, entry);
    return true;
  }

  /** Preis-Optionen gelten nur, solange der Hauptschalter an ist (im Panel sonst ausgegraut). */
  function isWatchlistPriceSaveActive() {
    const settings = loadSettings();
    return settings.adDetailExtrasEnabled !== false && settings.watchlistPriceSaveEnabled !== false;
  }

  function isWatchlistPriceDeleteActive() {
    const settings = loadSettings();
    return settings.adDetailExtrasEnabled !== false && settings.watchlistPriceDeleteOnRemove === true;
  }

  function waitMs(ms) {
    return new Promise((resolve) => window.setTimeout(resolve, ms));
  }

  /**
   * Prüft, ob ein Klick auf den nativen Merkliste-Button wirklich gewirkt hat (ausgeloggt
   * öffnet er z. B. nur den Login). Zuerst am umgeschalteten Button-Text der Anzeigenseite,
   * sonst über die echte Merkliste.
   */
  async function confirmWatchlistChange(adId, shouldBeOnList, card) {
    let matches = 0;
    for (let waited = 0; waited < 3000; waited += 150) {
      await waitMs(150);
      if (isDetailPage() && parseAdIdFromLocation() === adId) {
        const btn = findAdDetailWatchlistButton();
        // Zweimal in Folge, falls die Seite den Button vorab umschaltet und zurücknimmt.
        matches = btn && isWatchlistRemoveAction(btn) === shouldBeOnList ? matches + 1 : 0;
        if (matches >= 2) return true;
      } else if (card && !card.isConnected) {
        break;
      }
    }
    for (let attempt = 0; attempt < 3; attempt += 1) {
      if (attempt) await waitMs(1500);
      const serverIds = await fetchServerWatchlistIds();
      if (!serverIds) return false;
      if (serverIds.has(adId) === shouldBeOnList) return true;
    }
    return false;
  }

  /**
   * Vorgemerkte Merkliste-Klicks (adId -> {clickId, isRemove, priceText, at}). Sie überstehen
   * das Verlassen der Seite: Ist ein Klick dann noch nicht bestätigt, holt ihn der nächste
   * Seitenaufruf nach. Pro Anzeige zählt nur der letzte Klick.
   */
  const WATCHLIST_PENDING_MAX_AGE_MS = 10 * 60 * 1000;

  function loadPendingWatchlistClicks() {
    try {
      const parsed = JSON.parse(localStorage.getItem(WATCHLIST_PENDING_STORAGE_KEY) || "{}");
      if (!parsed || typeof parsed !== "object") return {};
      return Object.fromEntries(
        Object.entries(parsed).filter(
          ([, entry]) => entry && Date.now() - entry.at < WATCHLIST_PENDING_MAX_AGE_MS
        )
      );
    } catch {
      return {};
    }
  }

  function savePendingWatchlistClicks(map) {
    try {
      if (Object.keys(map).length) {
        localStorage.setItem(WATCHLIST_PENDING_STORAGE_KEY, JSON.stringify(map));
      } else {
        localStorage.removeItem(WATCHLIST_PENDING_STORAGE_KEY);
      }
    } catch {
      /* Speicher voll/gesperrt: Klick wird dann nur nicht nachgeholt */
    }
  }

  /** Übernimmt einen bestätigten Klick genau einmal, auch wenn mehrere Tabs ihn prüfen. */
  async function completeWatchlistClick(adId, clickId) {
    const pending = loadPendingWatchlistClicks();
    const entry = pending[adId];
    if (!entry || entry.clickId !== clickId) return;
    delete pending[adId];
    savePendingWatchlistClicks(pending);

    if (entry.isRemove) {
      markAdKnownOffWatchlist(adId);
      if (isWatchlistPriceDeleteActive()) clearPriceForAd(adId);
    } else {
      markAdKnownOnWatchlist(adId);
      if (isWatchlistPriceSaveActive()) await saveWatchlistPriceForAd(adId, entry.priceText);
    }
    refreshSearchWatchlistHeartButtons();
    scheduleKaPlusRefresh();
  }

  async function handleWatchlistPriceClick(el) {
    const context = resolveWatchlistContextFromClick(el);
    if (!context?.adId) return;
    const { adId, priceText } = context;
    const isRemove = isWatchlistRemoveAction(el);
    const clickId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const pending = loadPendingWatchlistClicks();
    pending[adId] = { clickId, isRemove, priceText, at: Date.now() };
    savePendingWatchlistClicks(pending);

    // Unbestätigte Klicks bleiben vorgemerkt (z. B. Rückfrage der Seite noch offen).
    if (await confirmWatchlistChange(adId, !isRemove, el.closest("article, li"))) {
      await completeWatchlistClick(adId, clickId);
    }
  }

  /** Beim Seitenstart: Klicks nachholen, deren Seite vor der Bestätigung verlassen wurde. */
  async function resumePendingWatchlistClicks() {
    for (const delay of [500, 3000, 10000]) {
      if (!Object.keys(loadPendingWatchlistClicks()).length) return;
      await waitMs(delay);
      const before = loadPendingWatchlistClicks();
      if (!Object.keys(before).length) return;
      const serverIds = await fetchServerWatchlistIds();
      if (!serverIds) continue;
      for (const [adId, entry] of Object.entries(before)) {
        if (serverIds.has(adId) !== entry.isRemove) await completeWatchlistClick(adId, entry.clickId);
      }
    }
  }

  function setupWatchlistPriceCapture() {
    if (document.documentElement.dataset.kaPlusWatchlistPriceCapture === "1") return;
    document.documentElement.dataset.kaPlusWatchlistPriceCapture = "1";
    document.addEventListener(
      "click",
      (ev) => {
        const target = ev.target instanceof Element ? ev.target : null;
        if (!target) return;
        const actionEl = target.closest("button, a");
        if (!actionEl || !isWatchlistActionElement(actionEl)) return;
        handleWatchlistPriceClick(actionEl);
      },
      true
    );
  }

  function getDescriptionText() {
    const box =
      document.querySelector("#viewad-description-text") ||
      document.querySelector("#viewad-description") ||
      document.querySelector('[data-component="Description"]');
    return box?.innerText?.trim() || "";
  }

  /** Merkmale als {label, value}; ohne erkennbaren Wert als {label: "", value: Gesamttext}. */
  function getDetailRows() {
    const list = document.querySelector("#viewad-details, [id*='viewad-details'], ul[class*='details']");
    if (!list) return [];
    const clean = (el) => (el?.innerText || "").replace(/\s+/g, " ").trim();
    const rows = [];
    list.querySelectorAll("li").forEach((li) => {
      const full = clean(li);
      if (!full || full.length >= 400) return;
      const value = clean(li.querySelector("[class*='detail--value']") || li.lastElementChild);
      const label = value && full.endsWith(value) ? full.slice(0, -value.length).trim() : "";
      rows.push(label ? { label, value } : { label: "", value: full });
    });
    return rows;
  }

  const KA_CATEGORY_CRUMB_SEP = " > ";

  /** Kein Statistik-Link („13 Anzeigen online“), sondern Anzeige eines Nutzernamens. */
  function isPlausibleSellerNameFromProfileLink(raw) {
    const t = String(raw || "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t || t.length > 72) return false;
    if (/\banzeigen\s+online\b/i.test(t)) return false;
    if (/^\d[\d\s.,]*\s+anzeigen\b/i.test(t)) return false;
    if (/^weitere\s+anzeigen/i.test(t)) return false;
    if (/^\d+\s*-\s*\d+/i.test(t)) return false;
    return true;
  }

  function getCategoryText() {
    const vap = document.querySelector("#vap-brdcrmb");
    if (vap) {
      /** Schema.org BreadcrumbList: ListItems mit itemprop=name */
      const listItems = [...vap.querySelectorAll("[itemprop='itemListElement'], [itemprop='itemlistelement']")];
      if (listItems.length) {
        const fromSchema = listItems
          .map((el) => {
            const nm =
              el.querySelector("[itemprop='name'], [itemprop='Name']") ||
              el.querySelector("a[href]");
            return (nm?.textContent || "")
              .replace(/\s+/g, " ")
              .trim();
          })
          .filter(Boolean);
        if (fromSchema.length >= 2) return fromSchema.join(KA_CATEGORY_CRUMB_SEP);
        if (fromSchema.length === 1) return fromSchema[0];
      }
      const nameProps = [...vap.querySelectorAll("[itemprop='name'], [itemprop='Name']")].filter(
        (el) => el.closest("#vap-brdcrmb") !== null
      );
      if (nameProps.length >= 2) {
        const crumbs = nameProps
          .map((el) => el.textContent?.replace(/\s+/g, " ").trim())
          .filter(Boolean);
        const dedup = [...new Set(crumbs)];
        if (dedup.length >= 2) return dedup.join(KA_CATEGORY_CRUMB_SEP);
      }
      const anchors = [...vap.querySelectorAll("a[href]")]
        .map((a) => a.textContent?.replace(/\s+/g, " ").trim())
        .filter(Boolean);
      if (anchors.length >= 2) return anchors.join(KA_CATEGORY_CRUMB_SEP);
      if (anchors.length === 1) return anchors[0];
      const t = vap.innerText?.replace(/\s+/g, " ").trim() || vap.textContent?.replace(/\s+/g, " ").trim() || "";
      if (t) {
        /** Sichtbare Trenner aus dem UI (falls im Text vorhanden) */
        const splitChev = t
          .split(/\s*[›»>]\s*/g)
          .map((s) => s.trim())
          .filter(Boolean);
        if (splitChev.length >= 2) return splitChev.join(KA_CATEGORY_CRUMB_SEP);
      }
      if (t) return t;
    }
    const nav = document.querySelector('nav[aria-label="Breadcrumb"], nav[aria-label*="readcrumb"]');
    if (!nav) return "";
    const parts = Array.from(nav.querySelectorAll("a"))
      .map((a) => a.textContent?.trim())
      .filter(Boolean);
    if (!parts.length) return nav.innerText?.replace(/\s+/g, " ").trim() || "";
    return parts.join(KA_CATEGORY_CRUMB_SEP);
  }

  /** Suchleiste: gewählte Hauptkategorie (z. B. aria-label „… - Autos“, Button-Text „Autos“). */
  function isHeaderSearchCategoryAutos() {
    const btn = document.querySelector("#search-category-menu-button");
    if (!btn) return false;
    const aria = normalizeText(btn.getAttribute("aria-label") || "");
    if (/\bautos\b/.test(aria) || /\bauto\b/.test(aria)) return true;
    const t = normalizeText(btn.textContent || "");
    return t === "autos" || t === "auto";
  }

  /** Autos-Anzeige: #vap-brdcrmb, Breadcrumb-nav, oder Header-Kategorie „Autos“. */
  function isAutosCategoryAd() {
    if (isHeaderSearchCategoryAutos()) return true;
    const vap = document.querySelector("#vap-brdcrmb");
    if (vap) {
      const t = normalizeText(vap.textContent || "");
      if (/\bautos\b|\bauto\s*,\s*rad\b/.test(t)) return true;
      for (const a of vap.querySelectorAll("a[href]")) {
        const href = a.getAttribute("href") || "";
        if (/\/s-autos\b/i.test(href) || /\/autos\//i.test(href)) return true;
      }
    }
    const nav = document.querySelector('nav[aria-label="Breadcrumb"], nav[aria-label*="readcrumb"]');
    if (!nav) return false;
    const links = nav.querySelectorAll("a[href]");
    for (const a of links) {
      const href = a.getAttribute("href") || "";
      if (/\/s-autos\b/i.test(href) || /\/autos\//i.test(href)) return true;
      if (normalizeText(a.textContent || "") === "autos") return true;
    }
    return false;
  }

  /** Text aus #viewad-configuration (Ausstattungsmerkmale), Einträge mit „ | “ trennen. */
  function getAutoEquipmentText() {
    const el = document.querySelector("#viewad-configuration");
    if (!el) return "";

    const collectUnique = (rawParts) => {
      const seen = new Set();
      const out = [];
      rawParts.forEach((raw) => {
        const one = raw.replace(/\s+/g, " ").trim();
        if (!one || one.length > 200) return;
        const key = normalizeText(one);
        if (!key || seen.has(key)) return;
        seen.add(key);
        out.push(one);
      });
      return out;
    };

    /** Kleinanzeigen Fahrzeuge: <ul class="checktaglist"><li class="checktag">…</li> */
    const fromChecktags = [...el.querySelectorAll("ul.checktaglist li.checktag, ul.checktaglist > li, li.checktag")]
      .map((node) => node.textContent?.replace(/\s+/g, " ").trim() || "")
      .filter(Boolean);
    let parts = collectUnique(fromChecktags);

    /** Weitere UI-Varianten: Chips als Link/Button. */
    if (parts.length < 2) {
      const chips = [...el.querySelectorAll("a[href],button[type='button'],button:not([type])")]
        .map((node) => node.textContent?.replace(/\s+/g, " ").trim() || "")
        .filter(Boolean);
      const merged = collectUnique([...fromChecktags, ...chips]);
      if (merged.length > parts.length) parts = merged;
    }

    /** Fallback: einzelne Blöcke als direkte Kinder (Verschachtelungsvarianten). */
    if (parts.length < 2) {
      const childTexts = [...el.children]
        .map((ch) => ch.innerText?.replace(/\s+/g, " ").trim() || "")
        .filter(Boolean);
      const alt = collectUnique(childTexts.filter((t) => t.length < 200));
      if (alt.length > parts.length) parts = alt;
    }

    if (parts.length >= 1) {
      parts.sort((a, b) =>
        normalizeText(a).localeCompare(normalizeText(b), "de", { sensitivity: "base" })
      );
      return parts.join(" | ");
    }
    const flat = el.innerText?.replace(/\s+/g, " ").trim() || "";
    return flat;
  }

  function getPostedDateText() {
    const extra = document.querySelector("#viewad-extra-info");
    if (extra) {
      const skipCntr = [...extra.querySelectorAll("span, time")].filter((el) => !el.closest("#viewad-cntr"));
      for (const el of skipCntr) {
        const t = el.textContent?.replace(/\s+/g, " ").trim() || "";
        if (/^\d{2}\.\d{2}\.\d{4}$/.test(t)) return t;
      }
      const timeInExtra = extra.querySelector("time[datetime]");
      if (timeInExtra) {
        return (
          timeInExtra.textContent?.trim() || timeInExtra.getAttribute("datetime") || ""
        );
      }
    }
    // Neues Layout ohne #viewad-extra-info: Das Datum steht direkt neben dem Aufrufzähler.
    let near = document.querySelector("#viewad-cntr")?.parentElement;
    for (let i = 0; i < 4 && near && near !== document.body; i += 1) {
      const dateEl = Array.from(near.querySelectorAll("span, time")).find((el) =>
        /^\d{2}\.\d{2}\.\d{4}$/.test(el.textContent.trim())
      );
      if (dateEl) return dateEl.textContent.trim();
      near = near.parentElement;
    }
    const main = document.querySelector("#viewad-main, main, article");
    if (!main) return "";
    const timeEl = main.querySelector("time[datetime]");
    return timeEl?.textContent?.trim() || timeEl?.getAttribute("datetime") || "";
  }

  function getViewCountText() {
    const n = document.querySelector("#viewad-cntr-num");
    const raw = n?.textContent?.replace(/\s+/g, " ").trim() || "";
    const t = raw.replace(/\./g, "").replace(/\s/g, "");
    return /^\d+$/.test(t) ? t : "";
  }

  function getLocationText() {
    const main = document.querySelector("#viewad-main, main, article");
    if (!main) return "";
    const loc =
      textOr("#viewad-locality") ||
      textOr('[data-testid="location"]') ||
      Array.from(main.querySelectorAll("span, div")).find((el) => /\d{5}\s/.test(el.textContent || ""))
        ?.textContent?.trim() ||
      "";
    return loc;
  }

  function parseSellerInfo() {
    const box =
      document.querySelector("#viewad-contact, #viewad-profile-box, [data-testid='seller-card'], [class*='seller']") ||
      document.body;
    const lines = (box.innerText || "")
      .split("\n")
      .map((line) => line.replace(/\s+/g, " ").trim())
      .filter(Boolean);

    const profileHrefCandidates = [...box.querySelectorAll("a[href]")].filter((a) => {
      const href = a.getAttribute("href") || "";
      return /s-bestandsliste\.html|[?&](?:userId|userid)=\d/i.test(href) || /\/pro\//i.test(href);
    });

    const plausibleCandidates = profileHrefCandidates.filter((a) =>
      isPlausibleSellerNameFromProfileLink(a.textContent)
    );

    let profileLink =
      plausibleCandidates.find((a) => typeof a.matches === "function" && a.matches("a.userprofile-vip")) || null;

    if (!profileLink && plausibleCandidates.length) {
      profileLink = plausibleCandidates.reduce((best, a) => {
        const len = String(a?.textContent || "")
          .replace(/\s+/g, " ")
          .trim().length;
        const bestLen = String(best?.textContent || "")
          .replace(/\s+/g, " ")
          .trim().length;
        return len > bestLen ? a : best;
      });
    }

    if (!profileLink) {
      profileLink =
        profileHrefCandidates.find((a) => typeof a.matches === "function" && a.matches("a.userprofile-vip")) || null;
    }

    const detailSpans = [...box.querySelectorAll("span[class*='userprofile-vip-details-text']")];
    const detailTexts = detailSpans
      .map((el) => el.textContent?.replace(/\s+/g, " ").trim() || "")
      .filter(Boolean);

    let type =
      detailTexts.find((line) => /privater nutzer|gewerblicher nutzer|gewerblicher anbieter/i.test(line)) ||
      "";

    let activeSince = "";
    const activeFromSpan = detailTexts.find((line) => /aktiv seit/i.test(line));
    if (activeFromSpan) {
      activeSince = activeFromSpan.replace(/^.*?aktiv seit\s*/i, "").trim();
    }

    const activeLine = lines.find((line) => /aktiv seit/i.test(line)) || "";
    if (!activeSince && activeLine) activeSince = activeLine.replace(/^.*?aktiv seit\s*/i, "").trim();
    if (!type) {
      type = lines.find((line) => /privater nutzer|gewerblicher nutzer|gewerblicher anbieter/i.test(line)) || "";
    }

    const profileHref = profileLink?.getAttribute("href") || "";
    const userIdMatch =
      profileHref.match(/[?&](?:userId|userid|u)=(\d+)/i) ||
      profileHref.match(/\/(?:u|user)\/(\d+)/i) ||
      null;
    const userId = userIdMatch ? userIdMatch[1] : "";

    let nameFromProfile = profileLink?.textContent
      ? String(profileLink.textContent)
          .replace(/\s+/g, " ")
          .trim()
      : "";
    if (nameFromProfile && !isPlausibleSellerNameFromProfileLink(nameFromProfile)) {
      nameFromProfile = "";
    }

    const name =
      nameFromProfile ||
      lines.find(
        (line) =>
          isPlausibleSellerNameFromProfileLink(line) &&
          !/^(lb|top zufriedenheit|sehr freundlich|zuverlässig|folgen|anzeige melden|privater nutzer|gewerblicher.*)$/i.test(
            line
          ) &&
          /^[A-Za-zÄÖÜäöüß][A-Za-zÄÖÜäöüß\s.'-]+$/.test(line) &&
          line.length >= 2
      ) ||
      "";

    return { name, userId, type, activeSince };
  }

  function bestUrlFromSrcset(srcset) {
    if (!srcset) return "";
    let bestUrl = "";
    let bestW = 0;
    srcset.split(",").forEach((part) => {
      const bits = part.trim().split(/\s+/);
      const url = bits[0];
      const desc = bits[1] || "";
      const m = desc.match(/^(\d+)w$/i);
      const w = m ? parseInt(m[1], 10) : 0;
      if (url && w >= bestW) {
        bestW = w;
        bestUrl = url;
      }
    });
    return bestUrl;
  }

  /**
   * Kleinanzeigen prod-ads images: größere Darstellung über rule-Parameter.
   * $_920.AUTO liefert 404 – ungültig. $_59 ist die übliche „große“ Stufe in Suche/Anzeige;
   * $_59.JPG ist oft größer als $_59.AUTO (per curl auf Live-URLs verifiziert).
   */
  const KLEINANZEIGEN_BEST_RULE = "$_59.JPG";
  const KLEINANZEIGEN_FALLBACK_RULE = "$_59.AUTO";

  function upgradeKleinanzeigenImageUrl(url) {
    if (!url || typeof url !== "string") return url;
    if (!/\/\/img\.kleinanzeigen\.de\//i.test(url) && !/\/\/imgs\.classifiedscdn\.kleinanzeigen\.de\//i.test(url)) {
      return url;
    }
    const R = KLEINANZEIGEN_BEST_RULE;
    let out = url;
    out = out.replace(/([?&])rule=\$_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, (_, sep) => `${sep}rule=${R}`);
    out = out.replace(/([?&])rule=_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, (_, sep) => `${sep}rule=${R}`);
    if (!/rule=/i.test(out)) out = out.replace(/\$_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, R);
    return out;
  }

  /** Zweite Stufe falls JPG-Regel einmal nicht liefert. */
  function kleinTo59AutoUrl(url) {
    if (!url || typeof url !== "string") return url;
    if (!/\/\/img\.kleinanzeigen\.de\//i.test(url) && !/\/\/imgs\.classifiedscdn\.kleinanzeigen\.de\//i.test(url)) {
      return url;
    }
    const R = KLEINANZEIGEN_FALLBACK_RULE;
    let out = url;
    out = out.replace(/([?&])rule=\$_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, (_, sep) => `${sep}rule=${R}`);
    out = out.replace(/([?&])rule=_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, (_, sep) => `${sep}rule=${R}`);
    if (!/rule=/i.test(out)) out = out.replace(/\$_\d+\.(AUTO|JPG|JPEG|WEBP)/gi, R);
    return out;
  }

  /** Numerischer Vergleich: höher = mehr erwartete Pixelqualität (JPG vor AUTO bei gleicher Stufe). */
  function kleinProdAdsUrlQuality(url) {
    try {
      const u = String(url || "");
      if (!/\/\/img\.kleinanzeigen\.de\/api\/v1\/prod-ads\/images\//i.test(u)) return 0;
      const m = u.match(/\$_?(\d+)\.(AUTO|JPG|JPEG|WEBP)/i);
      if (!m) return 100;
      const n = parseInt(m[1], 10);
      const typ = String(m[2]).toUpperCase();
      let q = n * 100;
      if (typ === "JPG" || typ === "JPEG") q += 50;
      else if (typ === "WEBP") q += 25;
      return q;
    } catch {
      return 0;
    }
  }

  function collectUrlsFromParsedListingDoc(doc) {
    const urls = [];
    if (!doc || !doc.querySelectorAll) return urls;
    const sel =
      "#viewad-images img, #viewad-images picture source, [id*='viewad-image'] img, [data-testid*='gallery'] img, [data-testid*='Gallery'] img, .vip-image-gallery img, .vip-image-gallery picture source";
    doc.querySelectorAll(sel).forEach((el) => {
      const tag = el.tagName && el.tagName.toUpperCase();
      if (tag === "SOURCE") {
        const s = el.getAttribute("srcset") || "";
        const b = bestUrlFromSrcset(s);
        if (b) urls.push(b);
      } else {
        const ss = el.getAttribute("srcset") || "";
        if (ss) {
          const b = bestUrlFromSrcset(ss);
          if (b) urls.push(b);
        }
        const src = el.getAttribute("src");
        if (src) urls.push(src);
      }
    });
    return urls;
  }

  /** Astro serialisiert Props als [Typ, Wert]: 0 = Wert/Objekt, 1 = Array. */
  function readAstroProp(entry) {
    return Array.isArray(entry) ? entry[1] : undefined;
  }

  /** Bild-URLs aus den Props einer Galerie-Komponente; null, wenn dort keine Bildliste steht. */
  function readAstroGalleryUrls(island) {
    try {
      const data = readAstroProp(JSON.parse(island.getAttribute("props") || "").data);
      const details = readAstroProp(data?.imageDetails);
      const list = readAstroProp(details?.imageList);
      if (!Array.isArray(list)) return null;
      return list
        .map((item) => {
          const image = readAstroProp(item) || {};
          // xLargeUrl ist die Variante, die auch die native Galerie lädt.
          return readAstroProp(image.xLargeUrl) || readAstroProp(image.largeUrl) || "";
        })
        .filter((url) => typeof url === "string" && url);
    } catch {
      return null;
    }
  }

  /**
   * Galerie genau dieser Anzeige als {island, urls}. Dieselben Props enthalten auch „ähnliche
   * Anzeigen“, daher zählt nur imageDetails.imageList; andere „…Gallery…“-Komponenten ohne
   * diese Liste werden übersprungen. null = nicht gefunden, urls [] = Anzeige ohne Bilder.
   */
  function findAstroGallery(doc) {
    for (const island of doc.querySelectorAll('astro-island[component-url*="Gallery"]')) {
      const urls = readAstroGalleryUrls(island);
      if (urls) return { island, urls };
    }
    return null;
  }

  async function fetchListingImageCandidates(listingHref, signal) {
    const r = await fetch(listingHref, {
      credentials: "include",
      redirect: "follow",
      signal,
      headers: { Accept: "text/html,application/xhtml+xml" },
    });
    if (!r.ok) return [];
    const doc = new DOMParser().parseFromString(await r.text(), "text/html");
    // Kein Durchsuchen des ganzen HTML: das würde Bilder ähnlicher Anzeigen mitliefern.
    return findAstroGallery(doc)?.urls || collectUrlsFromParsedListingDoc(doc);
  }

  function extractLikelyImageIdFromUrl(url) {
    if (!url) return "";
    try {
      const abs = new URL(url, location.href);
      const path = abs.pathname;
      const uuid = path.match(/\/prod-ads\/images\/[a-z0-9]{2}\/([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})\b/i);
      if (uuid) return uuid[1];
      const loose = path.match(/\/(?:prod-ads\/)?images\/[a-z0-9]{2}\/([a-f0-9-]{8,})\b/i);
      if (loose) return loose[1];
      return "";
    } catch {
      return "";
    }
  }

  /** Entfernt Duplikate (gleiches Bild in unterschiedlichen Auflösungen) und wählt jeweils die beste Regel. */
  function dedupeGalleryUrls(candidates) {
    const out = [];
    const seen = new Set();
    for (const raw of candidates) {
      if (!raw) continue;
      const upgraded = upgradeKleinanzeigenImageUrl(raw);
      const key = extractLikelyImageIdFromUrl(upgraded) || upgraded;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(upgraded);
    }
    return out;
  }

  /** Liefert alle Bilder der Anzeige in Galerie-Reihenfolge plus den Index des angeklickten Thumbnails. */
  async function resolveListingGallery(listingHref, thumbUrl, signal) {
    const cands = await fetchListingImageCandidates(listingHref, signal);
    const images = dedupeGalleryUrls(cands);
    if (!images.length) return { images: [], startIndex: 0 };
    const thumbKey = extractLikelyImageIdFromUrl(thumbUrl);
    let startIndex = 0;
    if (thumbKey) {
      const idx = images.findIndex((u) => extractLikelyImageIdFromUrl(u) === thumbKey);
      if (idx >= 0) startIndex = idx;
    }
    return { images, startIndex };
  }

  function bestImageUrlFromEl(el) {
    if (!el) return "";
    if (el.tagName === "SOURCE") {
      const u = bestUrlFromSrcset(el.getAttribute("srcset") || "");
      if (u) return u;
    }
    if (el.tagName === "IMG") {
      const fromSet = bestUrlFromSrcset(el.getAttribute("srcset") || "");
      if (fromSet) return fromSet;
      return el.currentSrc || el.getAttribute("src") || el.getAttribute("data-imgsrc") || "";
    }
    return "";
  }

  function collectGalleryImageUrls() {
    const gallery = findAstroGallery(document);
    if (gallery) return dedupeGalleryUrls(gallery.urls);
    // Nur echte Galerie-Container, nie die ganze Seite: sonst landen fremde Bilder im PDF.
    const root =
      document.getElementById("viewad-image")?.closest("astro-island") ||
      document.querySelector("#viewad-images, [id*='viewad-images'], .vip-image-gallery");
    if (!root) return [];
    const urls = Array.from(root.querySelectorAll("img, picture source"))
      .map(bestImageUrlFromEl)
      .filter((u) => u && !u.startsWith("data:") && !u.includes("sprite") && !u.includes("placeholder"));
    return dedupeGalleryUrls(urls);
  }

  function logPdfRuntime(stage, extra = {}) {
    const snapshot = {
      stage,
      hasJspdfNamespace: typeof globalThis.jspdf,
      hasJspdfCtor: typeof globalThis.jspdf?.jsPDF,
      hasGlobalJsPdfCtor: typeof globalThis.jsPDF,
      ...extra,
    };
    console.log("[Kleinanzeigen Plus][PDF Debug]", snapshot);
  }

  const pendingScripts = new Map();

  function loadScriptOnce(src) {
    if (pendingScripts.has(src)) return pendingScripts.get(src);
    // Immer ein frisches Element: ein bereits fehlgeschlagenes feuert nie wieder load/error.
    const promise = new Promise((resolve, reject) => {
      const script = document.createElement("script");
      script.src = src;
      script.async = true;
      script.crossOrigin = "anonymous";
      script.addEventListener("load", () => resolve(), { once: true });
      script.addEventListener(
        "error",
        () => {
          script.remove();
          reject(new Error(`Script load failed: ${src}`));
        },
        { once: true }
      );
      document.head.appendChild(script);
    }).finally(() => pendingScripts.delete(src));
    pendingScripts.set(src, promise);
    return promise;
  }

  async function ensureJsPdfAvailable() {
    const before = globalThis.jspdf?.jsPDF || globalThis.jsPDF;
    if (typeof before === "function") return before;
    logPdfRuntime("jspdf-missing-before-runtime-load");

    try {
      await loadScriptOnce(KA_PLUS_JSPDF_CDN_PRIMARY);
    } catch (errPrimary) {
      console.warn("[Kleinanzeigen Plus][PDF Debug] Primary jsPDF CDN load failed:", errPrimary);
      await loadScriptOnce(KA_PLUS_JSPDF_CDN_FALLBACK);
    }

    const after = globalThis.jspdf?.jsPDF || globalThis.jsPDF;
    if (typeof after !== "function") {
      logPdfRuntime("jspdf-still-missing-after-runtime-load");
      throw new Error("jsPDF fallback unavailable");
    }
    logPdfRuntime("jspdf-ready-after-runtime-load");
    return after;
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result || ""));
      fr.onerror = () => reject(new Error("Failed to convert blob to data URL"));
      fr.readAsDataURL(blob);
    });
  }

  async function fetchImageAsDataUrl(url) {
    const candidates = [...new Set([upgradeKleinanzeigenImageUrl(url), kleinTo59AutoUrl(url), url].filter(Boolean))];
    for (const candidate of candidates) {
      try {
        const res = await fetch(candidate, {
          method: "GET",
          mode: "cors",
          credentials: "omit",
          cache: "force-cache",
        });
        if (!res.ok) continue;
        const blob = await res.blob();
        if (!blob || !blob.size) continue;
        const dataUrl = await blobToDataUrl(blob);
        if (dataUrl.startsWith("data:image/")) {
          return { dataUrl, sourceUrl: candidate };
        }
      } catch {
        // Try next URL variant.
      }
    }
    return null;
  }

  /**
   * Wiederverwendete Design-Werte für den PDF-Export (RGB-Arrays für doc.setTextColor(),
   * Schriftgrößen/Zeilenabstände in mm/pt). Zentral benannt, damit an mehreren Stellen
   * gleich gemeinte Werte (z. B. „gedämpfter Hinweistext") nicht unbemerkt divergieren.
   */
  const PDF_COLOR_TEXT_DEFAULT = [22, 25, 33];
  const PDF_COLOR_SECTION_HEAD = [26, 31, 43];
  const PDF_COLOR_MUTED = [98, 107, 121];
  const PDF_COLOR_BODY = [28, 33, 44];
  const PDF_COLOR_FOOTNOTE = [112, 120, 134];
  const PDF_FONT_BODY = 10.6;
  const PDF_FONT_BODY_LARGE = 11.2;
  const PDF_FONT_EMPTY_STATE = 10.2;
  const PDF_FONT_SECTION_HEAD = 13.6;
  const PDF_FONT_MISSING_IMAGE = 8.2;
  const PDF_GAP_BODY = 4.8;
  const PDF_GAP_KEY_VALUE = 5.4;

  /** Von den PDF-Standardschriften darstellbar: Latin-1 plus Windows-1252-Sonderzeichen. */
  const PDF_SAFE_CHAR = /[\n\x20-\x7e\xa0-\xff€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ]/;
  const PDF_CHAR_REPLACEMENTS = {
    "\t": " ", "✓": "-", "✔": "-", "✅": "-", "☑": "-", "➤": "-", "►": "-", "▶": "-", "●": "•",
    "▪": "•", "■": "•", "→": "->", "➡": "->", "←": "<-", "★": "*", "☆": "*", "⭐": "*",
    "≥": ">=", "≤": "<=", "≈": "~", "−": "-", "‐": "-", "‑": "-", "ł": "l", "Ł": "L", "ı": "i",
    "đ": "d", "Đ": "D", "ẞ": "SS",
  };

  /**
   * Ein einziges nicht darstellbares Zeichen (z. B. Emoji) macht in jsPDF die ganze Zeile
   * unlesbar. Solche Zeichen werden ersetzt, Emojis entfernt, fremde Buchstaben zu „?“.
   */
  function toPdfSafeText(value) {
    let out = "";
    for (const ch of String(value ?? "").normalize("NFC").replace(/\r\n?/g, "\n")) {
      if (PDF_SAFE_CHAR.test(ch)) {
        out += ch;
        continue;
      }
      if (ch in PDF_CHAR_REPLACEMENTS) {
        out += PDF_CHAR_REPLACEMENTS[ch];
        continue;
      }
      const plain = ch.normalize("NFKD").replace(/[\u0300-\u036f]/g, "");
      if (plain && [...plain].every((c) => PDF_SAFE_CHAR.test(c))) out += plain;
      else if (/[\p{L}\p{N}]/u.test(ch)) out += "?";
    }
    return out.replace(/ {2,}/g, " ").trim();
  }

  function toPdfSafeData(data) {
    const safe = { ...data };
    Object.keys(safe).forEach((key) => {
      if (typeof safe[key] === "string" && key !== "url") safe[key] = toPdfSafeText(safe[key]);
    });
    safe.detailRows = (data.detailRows || []).map((row) => ({
      label: toPdfSafeText(row.label),
      value: toPdfSafeText(row.value),
    }));
    return safe;
  }

  async function exportPdfWithJsPdfFallback(rawData, filename, onProgress) {
    const data = toPdfSafeData(rawData);
    const Ctor = await ensureJsPdfAvailable();
    const doc = new Ctor({ unit: "mm", format: "a4", orientation: "portrait" });
    const pageW = doc.internal.pageSize.getWidth();
    const pageH = doc.internal.pageSize.getHeight();
    const margin = 14;
    const contentW = pageW - margin * 2;
    const PDF_SECTION_ORPHAN_MAX = 0.2;
    /** Linie + Abstand vor Abschnittstitel in mm (wie in section()). */
    const PDF_SECTION_HEAD_MM = 19;

    let y = margin;

    const estimateWrappedLinesHeight = (size, gapMm, widthMm, text) => {
      doc.setFont("helvetica", "normal");
      doc.setFontSize(size);
      const lines = doc.splitTextToSize(String(text || ""), widthMm);
      return Math.max(lines.length, 1) * gapMm;
    };

    const avoidSmallTailOnPage = (blockHeightMm) => {
      if (blockHeightMm <= 0) return;
      const usableBottom = pageH - margin;
      const remaining = usableBottom - y;
      if (blockHeightMm <= remaining) return;
      if (remaining <= 0.5 || remaining / blockHeightMm < PDF_SECTION_ORPHAN_MAX) {
        doc.addPage();
        y = margin;
      }
    };

    const ensureRoom = (needed = 6) => {
      if (y + needed <= pageH - margin) return;
      doc.addPage();
      y = margin;
    };
    const writeLine = (text, size = PDF_FONT_BODY, bold = false, gap = 5.1, color = PDF_COLOR_TEXT_DEFAULT) => {
      ensureRoom(gap + 1);
      doc.setTextColor(color[0], color[1], color[2]);
      doc.setFont("helvetica", bold ? "bold" : "normal");
      doc.setFontSize(size);
      doc.text(String(text || ""), margin, y);
      y += gap;
    };
    const writeWrapped = (text, size = PDF_FONT_BODY, bold = false, gap = 4.9, color = PDF_COLOR_TEXT_DEFAULT) => {
      doc.setTextColor(color[0], color[1], color[2]);
      doc.setFont("helvetica", bold ? "bold" : "normal");
      doc.setFontSize(size);
      const lines = doc.splitTextToSize(String(text || ""), contentW);
      lines.forEach((line) => {
        ensureRoom(gap + 1);
        doc.text(String(line), margin, y);
        y += gap;
      });
    };
    const section = (label) => {
      y += 5.2;
      ensureRoom(13);
      doc.setDrawColor(233, 237, 244);
      doc.setLineWidth(0.35);
      doc.line(margin, y - 6.2, pageW - margin, y - 6.2);
      writeLine(label, PDF_FONT_SECTION_HEAD, true, 6.4, PDF_COLOR_SECTION_HEAD);
    };
    const PDF_VALUE_X_OFFSET = 42;
    const splitKeyValue = (label, value) => {
      doc.setFontSize(11);
      doc.setFont("helvetica", "normal");
      const labelLines = doc.splitTextToSize(String(label || "-"), PDF_VALUE_X_OFFSET - 2);
      doc.setFont("helvetica", "bold");
      const valueLines = doc.splitTextToSize(String(value || "-"), contentW - PDF_VALUE_X_OFFSET);
      return { labelLines, valueLines, count: Math.max(labelLines.length, valueLines.length) };
    };
    const writeKeyValue = (label, value) => {
      const { labelLines, valueLines, count } = splitKeyValue(label, value);
      for (let i = 0; i < count; i += 1) {
        ensureRoom(PDF_GAP_KEY_VALUE);
        doc.setFontSize(11);
        if (labelLines[i]) {
          doc.setFont("helvetica", "normal");
          doc.setTextColor(...PDF_COLOR_MUTED);
          doc.text(String(labelLines[i]), margin, y);
        }
        if (valueLines[i]) {
          doc.setFont("helvetica", "bold");
          doc.setTextColor(25, 29, 37);
          doc.text(String(valueLines[i]), margin + PDF_VALUE_X_OFFSET, y);
        }
        y += PDF_GAP_KEY_VALUE;
      }
    };

    doc.setFont("helvetica", "bold");
    doc.setTextColor(18, 22, 30);
    doc.setFontSize(19.5);
    const titleLines = doc.splitTextToSize(String(data.title || "Anzeige"), contentW);
    const titleGap = 7.8;
    titleLines.forEach((line) => {
      ensureRoom(titleGap + 1);
      doc.text(String(line), margin, y);
      y += titleGap;
    });
    writeKeyValue("Anzeigen-ID", data.adId);
    writeKeyValue("Preis", data.price);
    writeKeyValue("Ort", data.location);
    writeKeyValue("Eingestellt", data.postedDate);
    writeKeyValue("Aufrufe", data.viewCount);
    writeKeyValue("Kategorie", data.category);
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    doc.setTextColor(...PDF_COLOR_MUTED);
    ensureRoom(PDF_GAP_KEY_VALUE);
    doc.text("URL", margin, y);
    const urlHrefRaw = String(data.url || "").trim();
    doc.setFont("helvetica", "normal");
    doc.setFontSize(11);
    const urlLines = doc.splitTextToSize(urlHrefRaw || "-", contentW - 58);
    const urlX = margin + 42;
    const urlLineGapMm = 5.1;
    const urlIsWeb = /^https?:\/\//i.test(urlHrefRaw);
    urlLines.forEach((line) => {
      ensureRoom(urlLineGapMm + 1);
      doc.setTextColor(25, 109, 210);
      const ln = String(line);
      if (urlIsWeb && typeof doc.textWithLink === "function") {
        doc.textWithLink(ln, urlX, y, { url: urlHrefRaw });
      } else {
        doc.text(ln, urlX, y);
        if (
          urlIsWeb &&
          typeof doc.link === "function" &&
          typeof doc.getTextWidth === "function"
        ) {
          const txtW = doc.getTextWidth(ln);
          const linkH = Math.max(urlLineGapMm * 0.92, 4.2);
          doc.link(urlX, y - linkH * 0.76, txtW + 2, linkH, { url: urlHrefRaw });
        }
      }
      y += urlLineGapMm;
    });

    const sellerBodyMm = 4 * PDF_GAP_KEY_VALUE;
    avoidSmallTailOnPage(PDF_SECTION_HEAD_MM + sellerBodyMm);
    section("Verkäufer");
    writeKeyValue("Name", data.sellerName);
    writeKeyValue("Nutzer-ID", data.sellerUserId);
    writeKeyValue("Typ", data.sellerType);
    writeKeyValue("Aktiv seit", data.sellerActiveSince);

    const details = Array.isArray(data.detailRows) ? data.detailRows : [];
    let detailsBodyMm = details.length ? 0 : PDF_GAP_BODY;
    doc.setFontSize(PDF_FONT_BODY);
    details.forEach((row) => {
      if (row.label) detailsBodyMm += splitKeyValue(row.label, row.value).count * PDF_GAP_KEY_VALUE;
      else detailsBodyMm += estimateWrappedLinesHeight(PDF_FONT_BODY, PDF_GAP_BODY, contentW, row.value);
    });
    avoidSmallTailOnPage(PDF_SECTION_HEAD_MM + detailsBodyMm);
    section("Details");
    if (!details.length)
      writeLine("(Keine strukturierten Merkmale gefunden)", PDF_FONT_EMPTY_STATE, false, PDF_GAP_BODY, PDF_COLOR_MUTED);
    details.forEach((row) => {
      if (row.label) {
        writeKeyValue(row.label, row.value);
      } else {
        writeWrapped(row.value, PDF_FONT_BODY, false, PDF_GAP_BODY);
      }
    });

    const equipmentText = String(data.equipmentText || "").trim();
    if (equipmentText) {
      const equipBodyMm = estimateWrappedLinesHeight(PDF_FONT_BODY_LARGE, 5.2, contentW, equipmentText);
      avoidSmallTailOnPage(PDF_SECTION_HEAD_MM + equipBodyMm);
      section("Ausstattung");
      writeWrapped(equipmentText, PDF_FONT_BODY_LARGE, false, 5.2, PDF_COLOR_BODY);
    }

    const descText = data.description || "(Keine Beschreibung)";
    const descBodyMm = estimateWrappedLinesHeight(PDF_FONT_BODY_LARGE, 5.35, contentW, descText);
    avoidSmallTailOnPage(PDF_SECTION_HEAD_MM + descBodyMm);
    section("Beschreibung");
    writeWrapped(descText, PDF_FONT_BODY_LARGE, false, 5.35, PDF_COLOR_BODY);

    const images = Array.isArray(data.imageUrls) ? data.imageUrls : [];
    if (!images.length) writeLine("(Keine Bilder erkannt)", PDF_FONT_EMPTY_STATE, false, PDF_GAP_BODY, PDF_COLOR_MUTED);
    let embeddedCount = 0;
    const total = Math.min(images.length, PDF_IMAGE_MAX);
    const perPage = 6;
    const gridGap = 3.8;
    const cellW = (contentW - gridGap) / 2;
    const cellH = 59;
    let lastPhotoPageBodyBottomYm = margin;
    for (let idx = 0; idx < total; idx += perPage) {
      doc.addPage();
      y = margin;
      doc.setFont("helvetica", "bold");
      doc.setFontSize(PDF_FONT_SECTION_HEAD);
      doc.setTextColor(...PDF_COLOR_SECTION_HEAD);
      doc.text(`Bilder (${images.length})`, margin, y + 2);
      const chunk = images.slice(idx, idx + perPage);
      for (let j = 0; j < chunk.length; j += 1) {
        const absoluteIndex = idx + j;
        const url = chunk[j];
        const row = Math.floor(j / 2);
        const col = j % 2;
        const x = margin + col * (cellW + gridGap);
        const top = margin + 8 + row * (cellH + 10);
        doc.setFont("helvetica", "bold");
        doc.setFontSize(PDF_FONT_BODY_LARGE);
        doc.setTextColor(44, 51, 66);
        doc.text(`${absoluteIndex + 1} / ${images.length}`, x, top + 3.2);

        const imageTop = top + 6;
        onProgress?.(absoluteIndex + 1, total);
        const loaded = await fetchImageAsDataUrl(url);
        if (!loaded) {
          doc.setFont("helvetica", "normal");
          doc.setFontSize(PDF_FONT_MISSING_IMAGE);
          doc.setTextColor(...PDF_COLOR_FOOTNOTE);
          const missing = doc.splitTextToSize(String(url || ""), cellW - 4);
          missing.slice(0, 4).forEach((line, lineIdx) => {
            doc.text(String(line), x + 2, imageTop + 6 + lineIdx * 3.8);
          });
          continue;
        }
        try {
          const props = doc.getImageProperties(loaded.dataUrl);
          const naturalW = props.width || 1;
          const naturalH = props.height || 1;
          const ratio = Math.min(cellW / naturalW, cellH / naturalH);
          const drawW = naturalW * ratio;
          const drawH = naturalH * ratio;
          const drawX = x + (cellW - drawW) / 2;
          const drawY = imageTop + (cellH - drawH) / 2;
          const format = loaded.dataUrl.startsWith("data:image/png") ? "PNG" : "JPEG";
          doc.addImage(loaded.dataUrl, format, drawX, drawY, drawW, drawH, undefined, "FAST");
          embeddedCount += 1;
        } catch {
          doc.setFont("helvetica", "normal");
          doc.setFontSize(PDF_FONT_MISSING_IMAGE);
          doc.setTextColor(...PDF_COLOR_FOOTNOTE);
          doc.text("Bild konnte nicht eingebettet werden.", x + 2, imageTop + 6);
        }
      }
      const pages = Math.ceil(total / perPage) || 1;
      doc.setFont("helvetica", "normal");
      doc.setFontSize(9);
      doc.setTextColor(122, 130, 143);
      doc.text(`${Math.floor(idx / perPage) + 1} / ${pages}`, pageW / 2, pageH - 8, { align: "center" });
      {
        const maxRowIdx =
          chunk.length === 0 ? 0 : Math.floor((chunk.length - 1) / 2);
        /** Unterkante Bildraster nur hier – NICHT bis pageH forcieren („Seite 4/4“ liegt im Freiraum darunter). */
        const gridBottomYm = margin + 8 + maxRowIdx * (cellH + 10) + 6 + cellH;
        lastPhotoPageBodyBottomYm = gridBottomYm + 8;
      }
    }
    logPdfRuntime("jspdf-images-embedded", {
      requested: total,
      embeddedCount,
    });

    /** Footer möglichst auf der zuletzt befüllten Seite; nur bei Kollision neue Seite. */
    doc.setFont("helvetica", "normal");
    doc.setFontSize(8.8);
    doc.setTextColor(...PDF_COLOR_FOOTNOTE);
    const hint =
      "Hinweis: Dieses PDF wurde automatisch von Kleinanzeigen Plus erstellt und dient ausschließlich der persönlichen Dokumentation. Kleinanzeigen Plus ist nicht verantwortlich für den Inhalt der Anzeige. Alle Rechte am Inhalt (Texte, Bilder) verbleiben beim jeweiligen Ersteller bzw. Rechteinhaber. Eine Weiterverbreitung oder kommerzielle Nutzung ist ohne ausdrückliche Genehmigung nicht gestattet.";
    const hintLinesFull = doc.splitTextToSize(hint, contentW);
    const footerLineGap = 4.1;
    const maxHintInFooter = 6;
    const hintLines = hintLinesFull.slice(0, maxHintInFooter);
    /** Baseline der obersten Footer-Zeile („Exportiert am …“), analog zur Zeichen-Schleife unten. */
    const estimateFooterExportBaselineYm = () => {
      let yf = pageH - margin;
      for (let i = hintLines.length - 1; i >= 0; i -= 1) {
        yf -= footerLineGap;
      }
      yf -= 1.2;
      yf -= footerLineGap;
      return yf;
    };

    const lastPgNum = doc.getNumberOfPages();
    doc.setPage(lastPgNum);
    const bodyDeepYm = total > 0 ? lastPhotoPageBodyBottomYm : y;
    const footerExportBaselineYm = estimateFooterExportBaselineYm();
    /** Inhalt liegt bis bodyDeepYm (große y nach unten); Footer-Block beginnt ab der Export-Baseline (kleinere y weiter oben). Überlappen, wenn sich die Bereiche schneiden. */
    if (bodyDeepYm >= footerExportBaselineYm) {
      doc.addPage();
      doc.setPage(doc.getNumberOfPages());
    }
    /** Von unten nach oben aufbauen, damit nichts über den unteren Rand hinausragt */
    let yFoot = pageH - margin;
    for (let i = hintLines.length - 1; i >= 0; i -= 1) {
      doc.text(String(hintLines[i]), margin, yFoot);
      yFoot -= footerLineGap;
    }
    yFoot -= 1.2;
    doc.text("Quelle: kleinanzeigen.de • PDF erstellt mit: Kleinanzeigen Plus", margin, yFoot);
    yFoot -= footerLineGap;
    doc.text(`Exportiert am: ${new Date().toLocaleString("de-DE")}`, margin, yFoot);

    const out = doc.output("blob");
    if (!out || out.size < 800) {
      throw new Error(`jsPDF generated suspiciously small blob: ${out ? out.size : 0}`);
    }
    const url = URL.createObjectURL(out);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 1500);
  }

  const PDF_BUTTON_IDLE_LABEL = "Als PDF speichern";

  function setPdfButtonState(btn, { busy, label }) {
    if (!btn) return;
    const spinner = btn.querySelector(".ka-plus-pdf-spinner");
    const labelEl = btn.querySelector("#ka-plus-pdf-btn-label");
    btn.disabled = !!busy;
    if (spinner) spinner.hidden = !busy;
    if (labelEl && label) labelEl.textContent = label;
  }

  /**
   * Einzige Quelle der Wahrheit für "läuft gerade ein PDF-Export für diese Anzeige".
   * Bewusst nicht am Button-DOM-Knoten festgemacht (z. B. via dataset), weil
   * injectAdNotesAndPdf() den Notizen/PDF-Block bei Settings-Änderungen komplett neu
   * aufbaut – ein DOM-gebundenes Flag würde dabei verloren gehen und die Sperre aushebeln.
   */
  let pdfExportBusyForAdId = null;

  function isPdfExportBusyForAd(adId) {
    return pdfExportBusyForAdId !== null && pdfExportBusyForAdId === adId;
  }

  function runPdfExport(adId, btn) {
    if (isPdfExportBusyForAd(adId)) return;
    pdfExportBusyForAdId = adId;
    setPdfButtonState(btn, { busy: true, label: "Wird erstellt…" });
    logPdfRuntime("runPdfExport-start");
    const title = getAdTitleText() || "Anzeige";
    const seller = parseSellerInfo();
    const category = getCategoryText();
    const equipmentText = isAutosCategoryAd() ? getAutoEquipmentText() : "";
    const data = {
      adId: adId || parseAdIdFromLocation() || "",
      title,
      price: getAdPriceText(),
      location: getLocationText(),
      postedDate: getPostedDateText(),
      viewCount: getViewCountText(),
      category,
      equipmentText,
      url: window.location.href,
      sellerName: seller.name,
      sellerUserId: seller.userId,
      sellerType: seller.type,
      sellerActiveSince: seller.activeSince,
      detailRows: getDetailRows(),
      description: getDescriptionText(),
      imageUrls: collectGalleryImageUrls(),
    };
    const filename = `Kleinanzeigen_${data.adId || "export"}.pdf`;
    const onProgress = (current, total) => {
      if (total > 0) {
        setPdfButtonState(btn, { busy: true, label: `Bilder werden geladen (${current}/${total})` });
      }
    };
    Promise.resolve()
      .then(() => {
        logPdfRuntime("before-jspdf-export", {
          titleLen: String(data.title || "").length,
          descLen: String(data.description || "").length,
          detailCount: Array.isArray(data.detailRows) ? data.detailRows.length : -1,
          imageCount: Array.isArray(data.imageUrls) ? data.imageUrls.length : -1,
        });
        return exportPdfWithJsPdfFallback(data, filename, onProgress);
      })
      .then(() => {
        setPdfButtonState(btn, { busy: true, label: "Fertig ✓" });
        return new Promise((resolve) => window.setTimeout(resolve, 1100));
      })
      .catch((err) => {
        console.error("[Kleinanzeigen Plus] PDF export failed:", err);
        window.alert("PDF konnte nicht erzeugt werden.");
      })
      .finally(() => {
        pdfExportBusyForAdId = null;
        setPdfButtonState(btn, { busy: false, label: PDF_BUTTON_IDLE_LABEL });
      });
  }

  function getAdDetailToolsLayoutKey(settings, adId) {
    const extrasOn = settings.adDetailExtrasEnabled !== false;
    return [
      adId,
      extrasOn && settings.notesEnabled !== false ? "n" : "",
      extrasOn && settings.pdfEnabled !== false ? "p" : "",
    ].join(":");
  }

  function isUserEditingKaPlusNotes() {
    const active = document.activeElement;
    return Boolean(active?.closest("#ka-plus-ad-tools"));
  }

  function syncDetailWatchlistPriceBlock(root, adId) {
    if (!root) return;
    const footer = root.querySelector(".ka-plus-notes-footer");
    const existingBlock = root.querySelector("#ka-plus-watchlist-price-block");
    const html = buildDetailWatchlistPriceHtml(adId);
    if (html) {
      if (existingBlock) {
        if (existingBlock.outerHTML === html.trim()) return;
        const wrap = document.createElement("div");
        wrap.innerHTML = html.trim();
        const nextBlock = wrap.firstElementChild;
        if (nextBlock) existingBlock.replaceWith(nextBlock);
      } else if (footer) {
        footer.insertAdjacentHTML("beforebegin", html);
      }
      return;
    }
    existingBlock?.remove();
  }

  function injectAdNotesAndPdf(forceRender = false) {
    if (!isDetailPage()) {
      const stale = document.getElementById("ka-plus-ad-tools");
      if (stale) stale.remove();
      return;
    }
    const adId = parseAdIdFromLocation();
    if (!adId) return;

    const settings = loadSettings();
    const extrasOn = settings.adDetailExtrasEnabled !== false;
    const notesEnabled = extrasOn && settings.notesEnabled !== false;
    const pdfEnabled = extrasOn && settings.pdfEnabled !== false;
    const priceBlockHtml = buildDetailWatchlistPriceHtml(adId);
    const priceBlockEnabled = Boolean(priceBlockHtml);
    const anyAdDetailTool = notesEnabled || pdfEnabled || priceBlockEnabled;
    const layoutKey = getAdDetailToolsLayoutKey(settings, adId);

    const existing = document.getElementById("ka-plus-ad-tools");
    if (existing) {
      const sameAd = existing.dataset.kaPlusAdId === adId;
      if (sameAd && isPdfExportBusyForAd(adId)) {
        // Block während eines laufenden PDF-Exports nicht neu aufbauen/entfernen –
        // sonst geht der Busy-Button samt Fortschrittsanzeige verloren (siehe
        // pdfExportBusyForAdId weiter oben).
        return;
      }
      if (!anyAdDetailTool) {
        existing.remove();
        return;
      }
      const sameLayout =
        Boolean(existing.dataset.kaPlusLayoutKey) && existing.dataset.kaPlusLayoutKey === layoutKey;
      if (sameAd && sameLayout) {
        if (!isUserEditingKaPlusNotes()) {
          syncDetailWatchlistPriceBlock(existing, adId);
        }
        return;
      }
      if (sameAd && isUserEditingKaPlusNotes()) {
        return;
      }
      existing.remove();
    }

    if (!anyAdDetailTool) return;

    const insertion = findAdNotesInsertionPoint();
    const insertParent = document.querySelector("#viewad-main") || document.body;
    if (!insertion?.node) {
      console.warn(
        "[Kleinanzeigen Plus] Notizen/PDF-Block: kein Ankerpunkt (Anzeige teilen/Merkliste-Button) gefunden – hänge stattdessen an #viewad-main/body an. Hat kleinanzeigen.de das Markup geändert?"
      );
    }

    const root = document.createElement("div");
    root.id = "ka-plus-ad-tools";
    root.dataset.kaPlusInjected = "1";
    root.dataset.kaPlusAdId = adId;
    root.dataset.kaPlusLayoutKey = layoutKey;
    const saved = loadNoteForAd(adId);

    root.innerHTML = `
      <style>
        #ka-plus-ad-tools {
          --ka-plus-card-pad: 12px;
          font-family: Arial, Helvetica, sans-serif;
          color: #111;
          margin: 16px 0 12px;
          padding: var(--ka-plus-card-pad);
          border: 1px solid #ddd;
          border-radius: 10px;
          background: #fff;
          box-sizing: border-box;
          width: 100%;
          max-width: 100%;
          align-self: stretch;
          min-width: 0;
        }
        #ka-plus-ad-tools .ka-plus-notes-title {
          font-weight: 700;
          font-size: 13px;
          letter-spacing: 0.04em;
          margin: 0 0 8px;
        }
        #ka-plus-ad-tools textarea.ka-plus-notes-input {
          width: 100%;
          min-height: 110px;
          box-sizing: border-box;
          border: 1px solid #ffb900;
          border-radius: 6px;
          padding: 8px;
          font-size: 13px;
          resize: vertical;
        }
        #ka-plus-ad-tools .ka-plus-notes-actions {
          display: flex;
          gap: 8px;
          margin-top: 8px;
        }
        #ka-plus-ad-tools .ka-plus-btn-del {
          flex: 1;
          border: none;
          border-radius: 999px;
          padding: 8px 12px;
          background: #8b1538;
          color: #fff;
          font-weight: 600;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          text-align: center;
        }
        #ka-plus-ad-tools .ka-plus-btn-pdf {
          margin-top: 10px;
          width: 100%;
          border: none;
          border-radius: 999px;
          padding: 10px 12px;
          min-height: 40px;
          background: #ffc107;
          color: #111;
          font-weight: 700;
          cursor: pointer;
          display: flex;
          align-items: center;
          justify-content: center;
          text-align: center;
          line-height: 1.2;
          gap: 8px;
        }
        #ka-plus-ad-tools .ka-plus-btn-pdf:disabled {
          cursor: default;
          opacity: 0.85;
        }
        #ka-plus-ad-tools .ka-plus-pdf-spinner {
          width: 15px;
          height: 15px;
          border-radius: 50%;
          border: 2px solid rgba(17, 17, 17, 0.25);
          border-top-color: #111;
          animation: ka-plus-pdf-spin 0.7s linear infinite;
          flex: none;
        }
        @keyframes ka-plus-pdf-spin {
          to {
            transform: rotate(360deg);
          }
        }
        #ka-plus-ad-tools .ka-plus-notes-footer {
          margin: var(--ka-plus-card-pad) 0 0;
          font-size: 11px;
          line-height: 1.35;
          color: #888;
          text-align: center;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-block {
          margin-top: 12px;
          padding-top: 12px;
          border-top: 1px solid #eee;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-history {
          list-style: none;
          margin: 0;
          padding: 0;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-history li {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
          align-items: baseline;
          margin: 0 0 6px;
          font-size: 13px;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-when {
          font-size: 12px;
          color: #666;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-latest {
          font-size: 11px;
          font-weight: 700;
          color: #0b3d6e;
          letter-spacing: 0.03em;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-compare {
          margin: 8px 0 0;
          font-size: 13px;
          font-weight: 700;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-compare.is-down {
          color: #1b7a3a;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-compare.is-up {
          color: #b42318;
        }
        #ka-plus-ad-tools .ka-plus-watchlist-price-compare.is-neutral {
          color: #555;
        }
      </style>
      ${
        notesEnabled
          ? `
      <p class="ka-plus-notes-title">MEINE NOTIZEN</p>
      <textarea class="ka-plus-notes-input" id="ka-plus-notes-ta" aria-label="Eigene Notiz zur Anzeige"></textarea>
      <div class="ka-plus-notes-actions">
        <button type="button" class="ka-plus-btn-del" id="ka-plus-notes-del">Löschen</button>
      </div>
      `
          : ""
      }
      ${
        pdfEnabled
          ? `<button type="button" class="ka-plus-btn-pdf" id="ka-plus-pdf-btn">
               <span class="ka-plus-pdf-spinner" id="ka-plus-pdf-spinner" hidden></span>
               <span id="ka-plus-pdf-btn-label">${PDF_BUTTON_IDLE_LABEL}</span>
             </button>`
          : ""
      }
      ${priceBlockHtml}
      <p class="ka-plus-notes-footer">Kleinanzeigen Plus</p>
    `;

    if (insertion?.node) {
      insertion.node.insertAdjacentElement(insertion.position, root);
    } else {
      insertParent.appendChild(root);
    }

    const ta = root.querySelector("#ka-plus-notes-ta");
    if (ta) {
      ta.value = saved;
      ta.addEventListener("input", () => {
        persistNoteForAd(adId, ta.value);
      });
      root.querySelector("#ka-plus-notes-del")?.addEventListener("click", () => {
        ta.value = "";
        persistNoteForAd(adId, "");
      });
    }
    root.querySelector("#ka-plus-pdf-btn")?.addEventListener("click", (ev) => {
      runPdfExport(adId, ev.currentTarget);
    });
  }

  function abortKaPlusLightboxFetch(lb) {
    if (!lb || !lb._kaPlusLightboxAbort) return;
    try {
      lb._kaPlusLightboxAbort.abort();
    } catch {
      /* ignore */
    }
    lb._kaPlusLightboxAbort = null;
  }

  function closeKaPlusLightbox() {
    const lb = document.getElementById("ka-plus-lightbox");
    if (!lb) return;
    abortKaPlusLightboxFetch(lb);
    lb.classList.remove("ka-open");
  }

  function ensureLightbox() {
    let lb = document.getElementById("ka-plus-lightbox");
    if (lb) {
      const inner = lb.querySelector("#ka-plus-lightbox-inner");
      const needsRebuild =
        !inner?.querySelector("#ka-plus-lightbox-figure-wrap") ||
        !inner?.querySelector("#ka-plus-lightbox-img-frame") ||
        !inner?.querySelector("#ka-plus-lightbox-prev") ||
        !inner?.querySelector("#ka-plus-lightbox-next") ||
        inner.firstElementChild?.id === "ka-plus-lightbox-toolbar";
      if (needsRebuild) {
        lb.remove();
        lb = null;
      }
    }
    if (lb) return lb;
    lb = document.createElement("div");
    lb.id = "ka-plus-lightbox";
    lb.innerHTML = `
      <style>
        #ka-plus-lightbox {
          display: none;
          position: fixed;
          inset: 0;
          z-index: 2147483000;
          background: rgba(0,0,0,0.78);
          align-items: stretch;
          justify-content: flex-start;
          padding: 4px 4px 8px;
          box-sizing: border-box;
          flex-direction: column;
          min-height: 100vh;
          min-height: 100dvh;
        }
        #ka-plus-lightbox.ka-open { display: flex; }
        #ka-plus-lightbox-inner {
          flex: 1 1 auto;
          min-height: 0;
          width: 100%;
          max-width: 100%;
          display: flex;
          flex-direction: column;
          align-items: stretch;
          justify-content: flex-start;
          box-sizing: border-box;
        }
        #ka-plus-lightbox-toolbar {
          flex: 0 0 auto;
          width: 100%;
          max-width: 100%;
          display: flex;
          justify-content: center;
          padding-top: 12px;
          padding-bottom: 4px;
          box-sizing: border-box;
        }
        #ka-plus-lightbox-link {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          padding: 10px 24px;
          border-radius: 9999px;
          background: #ffc107;
          color: #111;
          font-weight: 700;
          font-size: 14px;
          font-family: Arial, Helvetica, sans-serif;
          text-decoration: none;
          box-shadow: 0 2px 12px rgba(0,0,0,0.35);
          border: none;
          box-sizing: border-box;
          line-height: 1.2;
        }
        #ka-plus-lightbox-link:hover { filter: brightness(1.06); }
        #ka-plus-lightbox-figure-wrap {
          flex: 1 1 auto;
          min-height: 0;
          width: 100%;
          max-width: 100%;
          display: flex;
          align-items: center;
          justify-content: center;
          box-sizing: border-box;
          padding: 2px;
        }
        #ka-plus-lightbox-img-frame {
          position: relative;
          display: inline-block;
          line-height: 0;
          vertical-align: middle;
          max-width: calc(100vw - 44px);
          max-height: min(calc(100dvh - 98px), calc(100vh - 98px));
        }
        #ka-plus-lightbox-img {
          display: block;
          max-width: calc(100vw - 44px);
          max-height: min(calc(100dvh - 98px), calc(100vh - 98px));
          width: auto;
          height: auto;
          object-fit: contain;
          border-radius: 14px;
          box-shadow: 0 12px 48px rgba(0,0,0,0.55);
        }
        #ka-plus-lightbox-close {
          position: absolute;
          top: 6px;
          right: 6px;
          width: 44px;
          height: 44px;
          min-width: 44px;
          min-height: 44px;
          padding: 0;
          margin: 0;
          border: none;
          border-radius: 50%;
          box-sizing: border-box;
          background: #fff;
          color: #1d4b00;
          cursor: pointer;
          box-shadow: 0 3px 14px rgba(0,0,0,0.35);
          transform: none;
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 2;
        }
        #ka-plus-lightbox-close svg {
          display: block;
          flex-shrink: 0;
        }
        #ka-plus-lightbox-close:focus-visible {
          outline: 2px solid #ffc107;
          outline-offset: 2px;
        }
        #ka-plus-lightbox-prev,
        #ka-plus-lightbox-next {
          position: absolute;
          top: 50%;
          transform: translateY(-50%);
          width: 44px;
          height: 44px;
          min-width: 44px;
          min-height: 44px;
          padding: 0;
          margin: 0;
          border: none;
          border-radius: 50%;
          box-sizing: border-box;
          background: rgba(255,255,255,0.92);
          color: #1d4b00;
          cursor: pointer;
          box-shadow: 0 3px 14px rgba(0,0,0,0.35);
          display: flex;
          align-items: center;
          justify-content: center;
          z-index: 2;
        }
        #ka-plus-lightbox-prev { left: 6px; }
        #ka-plus-lightbox-next { right: 6px; }
        #ka-plus-lightbox-prev svg,
        #ka-plus-lightbox-next svg {
          display: block;
          flex-shrink: 0;
        }
        #ka-plus-lightbox-prev:focus-visible,
        #ka-plus-lightbox-next:focus-visible {
          outline: 2px solid #ffc107;
          outline-offset: 2px;
        }
        #ka-plus-lightbox-counter {
          position: absolute;
          bottom: 8px;
          left: 50%;
          transform: translateX(-50%);
          padding: 4px 12px;
          border-radius: 9999px;
          background: rgba(0,0,0,0.55);
          color: #fff;
          font-size: 12px;
          font-family: Arial, Helvetica, sans-serif;
          font-weight: 600;
          z-index: 2;
          pointer-events: none;
        }
        #ka-plus-lightbox[data-ka-multi="0"] #ka-plus-lightbox-prev,
        #ka-plus-lightbox[data-ka-multi="0"] #ka-plus-lightbox-next,
        #ka-plus-lightbox[data-ka-multi="0"] #ka-plus-lightbox-counter {
          display: none;
        }
      </style>
      <div id="ka-plus-lightbox-inner">
        <div id="ka-plus-lightbox-figure-wrap">
          <div id="ka-plus-lightbox-img-frame">
            <img id="ka-plus-lightbox-img" alt="Vergrößertes Anzeigenbild" />
            <button type="button" id="ka-plus-lightbox-close" aria-label="Schließen">
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M6 6l12 12M18 6L6 18" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round"/>
              </svg>
            </button>
            <button type="button" id="ka-plus-lightbox-prev" aria-label="Vorheriges Bild">
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <button type="button" id="ka-plus-lightbox-next" aria-label="Nächstes Bild">
              <svg width="20" height="20" viewBox="0 0 24 24" aria-hidden="true" focusable="false">
                <path d="M9 5l7 7-7 7" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/>
              </svg>
            </button>
            <div id="ka-plus-lightbox-counter"></div>
          </div>
        </div>
        <div id="ka-plus-lightbox-toolbar">
          <a id="ka-plus-lightbox-link" href="#" target="_blank" rel="noopener">Zur Anzeige</a>
        </div>
      </div>
    `;
    document.body.appendChild(lb);
    lb.querySelector("#ka-plus-lightbox-close").addEventListener("click", (e) => {
      e.stopPropagation();
      closeKaPlusLightbox();
    });
    lb.querySelector("#ka-plus-lightbox-link").addEventListener("click", (e) => e.stopPropagation());
    lb.querySelector("#ka-plus-lightbox-prev").addEventListener("click", (e) => {
      e.stopPropagation();
      stepKaPlusLightbox(-1);
    });
    lb.querySelector("#ka-plus-lightbox-next").addEventListener("click", (e) => {
      e.stopPropagation();
      stepKaPlusLightbox(1);
    });
    lb.addEventListener("click", (e) => {
      const onContent = e.target.closest("#ka-plus-lightbox-img-frame, #ka-plus-lightbox-link");
      if (!onContent) closeKaPlusLightbox();
    });
    return lb;
  }

  /** Aktualisiert Bildzähler und Sichtbarkeit der Pfeil-Buttons je nach Anzahl Galeriebilder. */
  function updateKaPlusLightboxNav(lb) {
    const gallery = lb._kaPlusGallery;
    const images = gallery?.images || [];
    const index = gallery?.index || 0;
    lb.dataset.kaMulti = images.length > 1 ? "1" : "0";
    const counter = lb.querySelector("#ka-plus-lightbox-counter");
    if (counter) counter.textContent = images.length > 1 ? `${index + 1} / ${images.length}` : "";
  }

  function showKaPlusLightboxImage(lb, index) {
    const gallery = lb._kaPlusGallery;
    if (!gallery || !gallery.images.length) return;
    const len = gallery.images.length;
    gallery.index = ((index % len) + len) % len;
    updateKaPlusLightboxNav(lb);

    const img = lb.querySelector("#ka-plus-lightbox-img");
    const url = gallery.images[gallery.index];
    const fallbacks = [kleinTo59AutoUrl(url)].filter((u) => u && u !== url);
    let fi = -1;
    img.onerror = function kaLbNavFallback() {
      fi += 1;
      if (fi < fallbacks.length) img.src = fallbacks[fi];
      else img.onerror = null;
    };
    img.src = url;
  }

  function stepKaPlusLightbox(delta) {
    const lb = document.getElementById("ka-plus-lightbox");
    if (!lb || !lb.classList.contains("ka-open")) return;
    const gallery = lb._kaPlusGallery;
    if (!gallery || gallery.images.length < 2) return;
    showKaPlusLightboxImage(lb, gallery.index + delta);
  }

  document.addEventListener("keydown", (e) => {
    const lb = document.getElementById("ka-plus-lightbox");
    if (!lb || !lb.classList.contains("ka-open")) return;
    if (e.key === "Escape") {
      closeKaPlusLightbox();
      return;
    }
    if (e.key === "ArrowLeft") {
      e.preventDefault();
      stepKaPlusLightbox(-1);
      return;
    }
    if (e.key === "ArrowRight") {
      e.preventDefault();
      stepKaPlusLightbox(1);
    }
  });

  function openLightbox(imageUrl, listingHref) {
    const lb = ensureLightbox();
    abortKaPlusLightboxFetch(lb);

    const img = lb.querySelector("#ka-plus-lightbox-img");
    const link = lb.querySelector("#ka-plus-lightbox-link");
    const thumb = imageUrl || "";
    const bestJpg = upgradeKleinanzeigenImageUrl(thumb);
    const bestAuto = kleinTo59AutoUrl(thumb);
    const tryUrls = [...new Set([bestJpg, bestAuto, thumb].filter(Boolean))];

    let tryIdx = 0;
    img.onload = null;
    img.onerror = function kaLbImgFallback() {
      tryIdx += 1;
      if (tryIdx < tryUrls.length) {
        img.src = tryUrls[tryIdx];
        return;
      }
      img.onerror = null;
    };
    img.src = tryUrls[0] || thumb;

    lb._kaPlusGallery = { images: [tryUrls[0] || thumb], index: 0 };
    updateKaPlusLightboxNav(lb);

    link.href = listingHref || "#";
    const toolbar = lb.querySelector("#ka-plus-lightbox-toolbar");
    if (toolbar) toolbar.style.display = listingHref ? "flex" : "none";
    link.style.display = listingHref ? "inline-flex" : "none";
    lb.classList.add("ka-open");

    if (!listingHref) return;

    const ac = new AbortController();
    lb._kaPlusLightboxAbort = ac;
    const fallbackSrc = tryUrls[0] || thumb;

    resolveListingGallery(listingHref, thumb, ac.signal)
      .then(({ images, startIndex }) => {
        if (ac.signal.aborted || !images.length) return;
        if (!lb.classList.contains("ka-open")) return;

        lb._kaPlusGallery = { images, index: startIndex };
        updateKaPlusLightboxNav(lb);

        const candidate = images[startIndex];
        const cur = img.currentSrc || img.src || "";
        try {
          if (candidate && new URL(candidate).href === new URL(cur, location.href).href) return;
        } catch {
          if (candidate === cur) return;
        }

        const qCand = kleinProdAdsUrlQuality(candidate);
        const qCur = kleinProdAdsUrlQuality(cur);
        if (qCand <= qCur) return;

        const fb = [...new Set([kleinTo59AutoUrl(candidate), fallbackSrc])].filter((u) => u && u !== candidate);
        let fi = -1;

        img.onerror = function kaLbHiFallback() {
          fi += 1;
          if (fi < fb.length) img.src = fb[fi];
          else img.onerror = null;
        };
        img.src = candidate;
      })
      .catch(() => {});
  }

  function findListingCardRoot(anchorLink) {
    const article = anchorLink.closest("article");
    if (article) return article;
    const li = anchorLink.closest("li");
    if (li && li.querySelector("img")) return li;
    let n = anchorLink.parentElement;
    for (let i = 0; i < 10 && n && n !== document.body; i++) {
      if (n.querySelector && n.querySelector("img")) {
        const imgs = n.querySelectorAll("img");
        if (imgs.length === 1 || anchorLink.href) return n;
      }
      n = n.parentElement;
    }
    return anchorLink.parentElement !== document.body ? anchorLink.parentElement : null;
  }

  function firstListingImage(card) {
    const img = card.querySelector("img");
    return img || null;
  }

  function ensureWatchlistCardExtrasStylesheet() {
    const styleId = "ka-plus-watchlist-extras-style-v4";
    let style = document.getElementById(styleId);
    if (!style) {
      document.getElementById("ka-plus-watchlist-extras-style")?.remove();
      document.getElementById("ka-plus-watchlist-extras-style-v2")?.remove();
      document.getElementById("ka-plus-watchlist-extras-style-v3")?.remove();
      style = document.createElement("style");
      style.id = styleId;
      document.documentElement.appendChild(style);
    }
    style.textContent = `
      .ka-plus-watchlist-card-wrap {
        display: block;
        width: 100%;
        box-sizing: border-box;
      }
      .ka-plus-watchlist-card-wrap > .ka-plus-watchlist-extras {
        display: flex;
        flex-direction: row;
        align-items: flex-start;
        flex-wrap: wrap;
        gap: 10px;
        width: 100%;
        margin: 0;
        padding: 8px 14px 10px;
        border-top: 1px solid #e8e8e8;
        background: #fafafa;
        box-sizing: border-box;
      }
      .ka-plus-watchlist-extras > .ka-plus-price-badge,
      .ka-plus-watchlist-extras > .ka-plus-card-note {
        flex: 1 1 calc(50% - 5px);
        min-width: 0;
        box-sizing: border-box;
      }
      .ka-plus-watchlist-extras > :only-child {
        flex: 1 1 100%;
        min-width: 100%;
        max-width: 100%;
      }
      .ka-plus-price-badge {
        position: static;
        display: flex;
        flex-direction: column;
        justify-content: flex-start;
        padding: 8px 10px;
        border: 1px solid #9ec5fe;
        border-radius: 6px;
        background: #eef5ff;
        box-sizing: border-box;
        font-family: Arial, Helvetica, sans-serif;
        font-size: 12px;
        line-height: 1.35;
        color: #0b3d6e;
        pointer-events: none;
      }
      .ka-plus-price-badge-title {
        margin: 0 0 2px;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.04em;
      }
      .ka-plus-price-badge-line {
        margin: 0;
      }
      .ka-plus-price-badge-line.is-down {
        color: #1b7a3a;
        font-weight: 700;
      }
      .ka-plus-price-badge-line.is-up {
        color: #b42318;
        font-weight: 700;
      }
      .ka-plus-price-badge-line.is-neutral {
        color: #555;
      }
      .ka-plus-price-badge-origin {
        margin: 2px 0 0;
        font-size: 11px;
        color: #4a6785;
      }
      .ka-plus-card-note {
        margin: 0;
        padding: 8px 10px 22px;
        border: 1px solid #ffe08a;
        border-radius: 6px;
        background: #fffaf0;
        height: 72px;
        box-sizing: border-box;
        display: flex;
        flex-direction: column;
        position: relative;
      }
      .ka-plus-card-note.is-expanded {
        height: 120px;
      }
      .ka-plus-card-note-title {
        margin: 0 0 4px;
        font-size: 14px;
        font-weight: 700;
        letter-spacing: 0.03em;
        color: #6b4d00;
      }
      .ka-plus-card-note-text {
        margin: 0;
        font-size: 14px;
        line-height: 1.35;
        color: #333;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
        flex: 1 1 auto;
        min-height: 0;
        overflow: hidden;
      }
      .ka-plus-card-note.is-expanded .ka-plus-card-note-text {
        overflow-y: auto;
      }
      .ka-plus-card-note-toggle {
        margin: 0;
        position: absolute;
        right: 10px;
        bottom: 8px;
        padding: 0;
        border: 0;
        background: transparent !important;
        box-shadow: none !important;
        appearance: none;
        color: #6b4d00;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        text-decoration: none;
        line-height: 1.2;
      }
      .ka-plus-card-note-toggle:hover,
      .ka-plus-card-note-toggle:focus-visible {
        text-decoration: underline;
      }
      .ka-plus-card-note-toggle[hidden] {
        display: none !important;
      }
    `;
  }

  function syncWatchlistNoteHeightToPrice(extras) {
    if (!extras?.classList.contains("ka-plus-watchlist-extras")) return;
    const badge = extras.querySelector(":scope > .ka-plus-price-badge");
    const note = extras.querySelector(":scope > .ka-plus-card-note");
    if (!note) return;
    if (note.classList.contains("is-expanded")) {
      note.style.height = `${WATCHLIST_NOTE_EXPANDED_HEIGHT_PX}px`;
      note.style.minHeight = "";
      return;
    }
    if (!badge) {
      note.style.height = "auto";
      note.style.minHeight = `${WATCHLIST_NOTE_COLLAPSED_HEIGHT_PX}px`;
      return;
    }
    note.style.minHeight = "";
    note.style.height = `${badge.offsetHeight}px`;
  }

  function syncAllWatchlistNoteHeights() {
    document.querySelectorAll(".ka-plus-watchlist-extras").forEach((extras) => {
      syncWatchlistNoteHeightToPrice(extras);
      const note = extras.querySelector(":scope > .ka-plus-card-note");
      if (note) updateCardNoteOverflowUi(note);
    });
  }

  function getWatchlistCardWrap(card) {
    if (!card) return null;
    const parent = card.parentElement;
    return parent?.classList.contains("ka-plus-watchlist-card-wrap") ? parent : null;
  }

  function ensureWatchlistCardWrapper(card) {
    if (!card) return null;
    const existingWrap = getWatchlistCardWrap(card);
    if (existingWrap) return existingWrap;
    const wrap = document.createElement("div");
    wrap.className = "ka-plus-watchlist-card-wrap";
    card.insertAdjacentElement("beforebegin", wrap);
    wrap.appendChild(card);
    return wrap;
  }

  function migrateLegacyWatchlistExtras(card) {
    const legacy = card.querySelector(":scope > .ka-plus-watchlist-extras");
    if (!legacy) return;
    const wrap = ensureWatchlistCardWrapper(card);
    let extras = wrap.querySelector(":scope > .ka-plus-watchlist-extras");
    if (!extras) {
      extras = document.createElement("div");
      extras.className = "ka-plus-watchlist-extras";
      wrap.appendChild(extras);
    }
    while (legacy.firstChild) extras.appendChild(legacy.firstChild);
    legacy.remove();
    card.classList.remove("ka-plus-watchlist-extras-host");
  }

  function unwrapWatchlistCardIfBare(card) {
    const wrap = getWatchlistCardWrap(card);
    if (!wrap) return;
    const extras = wrap.querySelector(":scope > .ka-plus-watchlist-extras");
    if (extras?.children.length) return;
    extras?.remove();
    if (wrap.parentElement) {
      wrap.parentElement.insertBefore(card, wrap);
      wrap.remove();
    }
  }

  function getWatchlistCardExtrasContainer(card, create = true) {
    if (!card) return null;
    migrateLegacyWatchlistExtras(card);
    const wrap = create ? ensureWatchlistCardWrapper(card) : getWatchlistCardWrap(card);
    if (!wrap) return null;
    let extras = wrap.querySelector(":scope > .ka-plus-watchlist-extras");
    if (!extras && create) {
      extras = document.createElement("div");
      extras.className = "ka-plus-watchlist-extras";
      wrap.appendChild(extras);
    }
    return extras;
  }

  function findWatchlistPriceBadge(card) {
    const wrap = getWatchlistCardWrap(card);
    if (wrap) {
      return wrap.querySelector(":scope > .ka-plus-watchlist-extras > .ka-plus-price-badge");
    }
    return card.querySelector(".ka-plus-price-badge");
  }

  function findWatchlistCardNote(card) {
    const wrap = getWatchlistCardWrap(card);
    if (wrap) {
      return wrap.querySelector(":scope > .ka-plus-watchlist-extras > .ka-plus-card-note");
    }
    return card.querySelector(".ka-plus-card-note");
  }

  function removeWatchlistCardExtrasContainerIfEmpty(card) {
    if (!card) return;
    migrateLegacyWatchlistExtras(card);
    const wrap = getWatchlistCardWrap(card);
    if (!wrap) {
      card.classList.remove("ka-plus-watchlist-extras-host");
      return;
    }
    const extras = wrap.querySelector(":scope > .ka-plus-watchlist-extras");
    if (extras && !extras.children.length) extras.remove();
    unwrapWatchlistCardIfBare(card);
    card.classList.remove("ka-plus-watchlist-extras-host");
  }

  function ensureCardNotesStylesheet() {
    ensureWatchlistCardExtrasStylesheet();
  }

  function getCardForWatchlistExtra(el) {
    const wrap = el.closest(".ka-plus-watchlist-card-wrap");
    return wrap?.querySelector(":scope > article") || el.closest("article");
  }

  function clearCardNotes() {
    document.querySelectorAll(".ka-plus-card-note").forEach((el) => {
      const card = getCardForWatchlistExtra(el);
      el.remove();
      if (card) removeWatchlistCardExtrasContainerIfEmpty(card);
    });
    document.querySelectorAll("article.ka-plus-card-note-host").forEach((card) => {
      card.classList.remove("ka-plus-card-note-host");
      card.classList.remove("ka-plus-card-note-expanded");
    });
  }

  function updateCardNoteOverflowUi(root) {
    const textEl = root.querySelector(".ka-plus-card-note-text");
    const toggle = root.querySelector(".ka-plus-card-note-toggle");
    if (!textEl || !toggle) return;

    const wasExpanded = root.classList.contains("is-expanded");
    const extras = root.closest(".ka-plus-watchlist-extras");
    const hasBadge = Boolean(extras?.querySelector(":scope > .ka-plus-price-badge"));

    root.classList.remove("is-expanded");
    syncWatchlistNoteHeightToPrice(extras);

    if (!hasBadge) {
      root.style.height = "auto";
      root.style.minHeight = `${WATCHLIST_NOTE_COLLAPSED_HEIGHT_PX}px`;
      if (root.scrollHeight <= WATCHLIST_NOTE_COLLAPSED_HEIGHT_PX + 2) {
        toggle.hidden = true;
        root.classList.remove("is-expanded");
        getCardForWatchlistExtra(root)?.classList.remove("ka-plus-card-note-expanded");
        toggle.textContent = "Mehr anzeigen";
        return;
      }
      root.style.height = `${WATCHLIST_NOTE_COLLAPSED_HEIGHT_PX}px`;
    }

    const hasOverflow = textEl.scrollHeight > textEl.clientHeight + 1;

    if (!hasOverflow) {
      toggle.hidden = true;
      root.classList.remove("is-expanded");
      getCardForWatchlistExtra(root)?.classList.remove("ka-plus-card-note-expanded");
      toggle.textContent = "Mehr anzeigen";
      return;
    }

    toggle.hidden = false;
    if (wasExpanded) {
      root.classList.add("is-expanded");
      root.style.height = `${WATCHLIST_NOTE_EXPANDED_HEIGHT_PX}px`;
      getCardForWatchlistExtra(root)?.classList.add("ka-plus-card-note-expanded");
      toggle.textContent = "Weniger anzeigen";
    } else {
      getCardForWatchlistExtra(root)?.classList.remove("ka-plus-card-note-expanded");
      toggle.textContent = "Mehr anzeigen";
    }
  }

  function clearCardPriceBadges() {
    document.querySelectorAll(".ka-plus-price-badge").forEach((el) => {
      const card = getCardForWatchlistExtra(el);
      el.remove();
      if (card) removeWatchlistCardExtrasContainerIfEmpty(card);
    });
    document.querySelectorAll("article.ka-plus-price-badge-host").forEach((card) => {
      card.classList.remove("ka-plus-price-badge-host");
    });
  }

  function ensureCardPriceBadgeStylesheet() {
    ensureWatchlistCardExtrasStylesheet();
  }

  function buildWatchlistPriceBadgeHtml(priceData, currentPriceText) {
    const latest = getLatestPriceEntry(priceData);
    if (!latest) return "";
    const savedLabel = latest.priceText || formatEuroFromCents(latest.priceCents);
    const savedAt = formatPriceSavedAt(latest.savedAt);
    const currentParsed = parseEuroPrice(currentPriceText);
    let compareHtml = "";
    if (currentParsed) {
      const delta = buildPriceDeltaLabel(latest.priceCents, currentParsed.priceCents);
      const toneClass =
        delta?.tone === "down" ? "is-down" : delta?.tone === "up" ? "is-up" : "is-neutral";
      const nowLabel = currentParsed.priceText || formatEuroFromCents(currentParsed.priceCents);
      compareHtml = `<p class="ka-plus-price-badge-line ${toneClass}">Jetzt: ${escapeHtml(nowLabel)}${delta?.text ? ` (${escapeHtml(delta.text)})` : ""}</p>`;
    }
    const first = getFirstPriceEntry(priceData);
    const originHtml =
      priceData.entries.length > 1 && first && first.priceCents !== latest.priceCents
        ? `<p class="ka-plus-price-badge-origin">Ursprünglich: ${escapeHtml(first.priceText || formatEuroFromCents(first.priceCents))}</p>`
        : "";
    return `
      <p class="ka-plus-price-badge-title">GEMERKTER PREIS</p>
      <p class="ka-plus-price-badge-line">${escapeHtml(savedLabel)}${savedAt ? ` · ${escapeHtml(savedAt)}` : ""}</p>
      ${compareHtml}
      ${originHtml}
    `;
  }

  function renderWatchlistPriceBadges() {
    if (!isWatchlistPage()) return;
    const settings = loadSettings();
    const visible =
      settings.adDetailExtrasEnabled !== false && settings.watchlistPriceShowEnabled !== false;
    if (!visible) {
      clearCardPriceBadges();
      return;
    }

    ensureCardPriceBadgeStylesheet();
    const cards = Array.from(document.querySelectorAll("article")).filter((card) =>
      card.querySelector('a[href*="/s-anzeige/"]')
    );

    cards.forEach((card) => {
      const link = card.querySelector('a[href*="/s-anzeige/"]');
      const adId = parseAdIdFromHref(link?.getAttribute("href") || "");
      const priceData = loadPriceDataForAd(adId || "");
      const existing = findWatchlistPriceBadge(card);

      if (!priceData.entries.length) {
        if (existing) existing.remove();
        card.classList.remove("ka-plus-price-badge-host");
        removeWatchlistCardExtrasContainerIfEmpty(card);
        return;
      }

      const extras = getWatchlistCardExtrasContainer(card);
      let badge = existing;
      if (!badge) {
        badge = document.createElement("div");
        badge.className = "ka-plus-price-badge";
      }
      if (extras.firstElementChild !== badge) extras.prepend(badge);
      const html = buildWatchlistPriceBadgeHtml(priceData, getPriceTextFromListingCard(card));
      if (badge._kaPlusHtml !== html) {
        badge.innerHTML = html;
        badge._kaPlusHtml = html;
      }
      card.classList.add("ka-plus-price-badge-host");
    });
    syncAllWatchlistNoteHeights();
  }

  function buildDetailWatchlistPriceHtml(adId) {
    const settings = loadSettings();
    const show =
      settings.adDetailExtrasEnabled !== false && settings.watchlistPriceShowEnabled !== false;
    const priceData = loadPriceDataForAd(adId);
    if (!show || !priceData.entries.length) return "";

    const currentParsed = parseEuroPrice(getAdPriceText());
    const latest = getLatestPriceEntry(priceData);
    let compareHtml = "";
    if (latest && currentParsed) {
      const delta = buildPriceDeltaLabel(latest.priceCents, currentParsed.priceCents);
      const toneClass =
        delta?.tone === "down" ? "is-down" : delta?.tone === "up" ? "is-up" : "is-neutral";
      compareHtml = `<p class="ka-plus-watchlist-price-compare ${toneClass}">Aktuell: ${escapeHtml(currentParsed.priceText)}${delta?.text ? ` (${escapeHtml(delta.text)})` : ""}</p>`;
    }

    const historyHtml = priceData.entries
      .map((entry, idx) => {
        const label = entry.priceText || formatEuroFromCents(entry.priceCents);
        const when = formatPriceSavedAt(entry.savedAt);
        return `<li><span>${escapeHtml(label)}</span>${when ? `<span class="ka-plus-watchlist-price-when">${escapeHtml(when)}</span>` : ""}${idx === priceData.entries.length - 1 ? `<span class="ka-plus-watchlist-price-latest">neueste</span>` : ""}</li>`;
      })
      .join("");

    return `
      <div class="ka-plus-watchlist-price-block" id="ka-plus-watchlist-price-block">
        <p class="ka-plus-notes-title">MEIN MERKLISTEN-PREIS</p>
        <ul class="ka-plus-watchlist-price-history">${historyHtml}</ul>
        ${compareHtml}
      </div>
    `;
  }

  function renderNotesOnListingCards() {
    if (!isWatchlistPage()) return;
    const settings = loadSettings();
    const notesVisible =
      settings.adDetailExtrasEnabled !== false &&
      settings.notesEnabled !== false &&
      settings.watchlistNotesEnabled !== false;
    if (!notesVisible) {
      clearCardNotes();
      return;
    }

    ensureCardNotesStylesheet();
    const cards = Array.from(document.querySelectorAll("article")).filter((card) =>
      card.querySelector('a[href*="/s-anzeige/"]')
    );

    cards.forEach((card) => {
      const link = card.querySelector('a[href*="/s-anzeige/"]');
      const adId = parseAdIdFromHref(link?.getAttribute("href") || "");
      const note = loadNoteForAd(adId || "").trim();
      const existing = findWatchlistCardNote(card);

      if (!note) {
        if (existing) existing.remove();
        card.classList.remove("ka-plus-card-note-host");
        removeWatchlistCardExtrasContainerIfEmpty(card);
        return;
      }

      const extras = getWatchlistCardExtrasContainer(card);
      let root = existing;
      if (!root) {
        root = document.createElement("div");
        root.className = "ka-plus-card-note";
        root.innerHTML = `
          <p class="ka-plus-card-note-title">MEINE NOTIZ</p>
          <p class="ka-plus-card-note-text"></p>
          <button type="button" class="ka-plus-card-note-toggle" hidden>Mehr anzeigen</button>
        `;
        root.querySelector(".ka-plus-card-note-toggle")?.addEventListener("click", () => {
          const toggle = root.querySelector(".ka-plus-card-note-toggle");
          const willExpand = !root.classList.contains("is-expanded");
          if (willExpand) {
            root.classList.add("is-expanded");
            card.classList.add("ka-plus-card-note-expanded");
            root.style.height = `${WATCHLIST_NOTE_EXPANDED_HEIGHT_PX}px`;
            if (toggle) toggle.textContent = "Weniger anzeigen";
            return;
          }
          root.classList.remove("is-expanded");
          card.classList.remove("ka-plus-card-note-expanded");
          if (toggle) toggle.textContent = "Mehr anzeigen";
          updateCardNoteOverflowUi(root);
        });
        extras.appendChild(root);
      } else if (root.parentElement !== extras) {
        extras.appendChild(root);
      }

      const textEl = root.querySelector(".ka-plus-card-note-text");
      if (textEl && textEl.textContent !== note) textEl.textContent = note;
      card.classList.add("ka-plus-card-note-host");
    });
    syncAllWatchlistNoteHeights();
  }

  function collectSearchListingCards() {
    let cards = Array.from(document.querySelectorAll("article")).filter(
      (a) => a.querySelector('a[href*="/s-anzeige/"]') && a.querySelector("img")
    );
    if (!cards.length) {
      cards = Array.from(document.querySelectorAll('a[href*="/s-anzeige/"]'))
        .map((link) => findListingCardRoot(link))
        .filter((c, i, arr) => c && c.querySelector?.("img") && arr.indexOf(c) === i);
    }
    return cards;
  }

  function enhanceSearchCards() {
    if (!isSearchPage()) return;
    if (loadSettings().lupeEnabled === false) return;
    const cards = collectSearchListingCards();
    cards.forEach((card) => {
      if (card.querySelector(".ka-plus-lupe-btn")) return;
      const link = card.querySelector('a[href*="/s-anzeige/"]');
      const img = firstListingImage(card);
      if (!link || !img || !card.contains(img)) return;

      card.dataset.kaPlusLupe = "1";
      const href = link.getAttribute("href") || "";
      let wrap = img.parentElement;
      if (!wrap) return;
      if (window.getComputedStyle(wrap).position === "static") wrap.style.position = "relative";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ka-plus-lupe-btn";
      btn.title = "Bild vergrößern";
      btn.setAttribute("aria-label", "Bild vergrößern");
      btn.innerHTML = `
        <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="display:block;">
          <circle cx="10" cy="10" r="6.5" fill="none" stroke="#fff" stroke-width="2"/>
          <line x1="15" y1="15" x2="21" y2="21" stroke="#fff" stroke-width="2.5" stroke-linecap="round"/>
        </svg>
      `;
      Object.assign(btn.style, {
        position: "absolute",
        left: "8px",
        top: "8px",
        transform: "none",
        width: "40px",
        height: "40px",
        minWidth: "40px",
        minHeight: "40px",
        aspectRatio: "1 / 1",
        boxSizing: "border-box",
        borderRadius: "50%",
        border: "none",
        background: "#ffc107",
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
        zIndex: "5",
        padding: "0",
        lineHeight: "0",
      });

      const listingUrl = new URL(href, window.location.origin).href;
      const onLupeClick = (ev) => {
        ev.preventDefault();
        ev.stopPropagation();
        const url =
          bestUrlFromSrcset(img.getAttribute("srcset") || "") || img.currentSrc || img.getAttribute("src") || "";
        if (url) openLightbox(url, listingUrl);
      };
      btn.addEventListener("click", onLupeClick, true);

      wrap.appendChild(btn);
    });
  }

  function syncLupeUi() {
    if (!isSearchPage()) return;
    const lupeEnabled = loadSettings().lupeEnabled !== false;
    if (!lupeEnabled) {
      document.querySelectorAll(".ka-plus-lupe-btn").forEach((btn) => btn.remove());
      document.querySelectorAll("[data-ka-plus-lupe='1']").forEach((card) => {
        delete card.dataset.kaPlusLupe;
      });
      closeKaPlusLightbox();
      return;
    }
    enhanceSearchCards();
  }

  const KA_PLUS_HEART_OUTLINE_SVG = `
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="display:block;">
      <path transform="translate(1,0)" d="M12 20.2s-7.6-4.6-10.2-9.1C.3 8.4 1.4 5 4.6 4.1c2.1-.6 4.2.3 5.4 2.1.4.6 1.6.6 2 0 1.2-1.8 3.3-2.7 5.4-2.1 3.2.9 4.3 4.3 2.8 7-2.6 4.5-10.2 9.1-10.2 9.1z"
        fill="none" stroke="#fff" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
    </svg>
  `;
  const KA_PLUS_HEART_FILLED_SVG = `
    <svg width="18" height="18" viewBox="0 0 24 24" aria-hidden="true" style="display:block;">
      <path transform="translate(1,0)" d="M12 20.2s-7.6-4.6-10.2-9.1C.3 8.4 1.4 5 4.6 4.1c2.1-.6 4.2.3 5.4 2.1.4.6 1.6.6 2 0 1.2-1.8 3.3-2.7 5.4-2.1 3.2.9 4.3 4.3 2.8 7-2.6 4.5-10.2 9.1-10.2 9.1z"
        fill="#e6193c" stroke="#e6193c" stroke-width="1.8" stroke-linejoin="round" stroke-linecap="round"/>
    </svg>
  `;

  function setHeartButtonState(btn, onWatchlist) {
    btn.dataset.kaPlusHeartOn = onWatchlist ? "1" : "0";
    btn.innerHTML = onWatchlist ? KA_PLUS_HEART_FILLED_SVG : KA_PLUS_HEART_OUTLINE_SVG;
    btn.title = onWatchlist ? "Von Merkliste entfernen" : "Zur Merkliste hinzufügen";
    btn.setAttribute("aria-label", btn.title);
    btn.setAttribute("aria-pressed", onWatchlist ? "true" : "false");
  }

  function onSearchCardHeartClick(btn, adId) {
    if (btn.dataset.kaPlusHeartBusy === "1") return;
    const wasOn = btn.dataset.kaPlusHeartOn === "1";
    const action = wasOn ? "del" : "store";
    btn.dataset.kaPlusHeartBusy = "1";
    setHeartButtonState(btn, !wasOn);
    btn.style.opacity = "0.6";
    postWatchlistAction(adId, action).then((ok) => {
      btn.dataset.kaPlusHeartBusy = "0";
      btn.style.opacity = "1";
      if (ok) {
        if (wasOn) {
          markAdKnownOffWatchlist(adId);
          if (isWatchlistPriceDeleteActive()) {
            clearPriceForAd(adId);
            scheduleKaPlusRefresh();
          }
          return;
        }
        markAdKnownOnWatchlist(adId);
        if (!isWatchlistPriceSaveActive()) return;
        const priceText = getPriceTextFromListingCard(btn.closest("article, li"));
        saveWatchlistPriceForAd(adId, priceText).then((saved) => {
          if (saved) scheduleKaPlusRefresh();
        });
        return;
      }
      setHeartButtonState(btn, wasOn);
    });
  }

  /**
   * Serverabgleich für den Merkliste-Status: der lokale Cache (kaPlusKnownWatchlistIdsV1)
   * kennt anfangs nur Anzeigen, die in diesem Browser über dieses Skript be- oder entmerkt
   * wurden. Anzeigen, die vorher oder anderswo gemerkt wurden, würden sonst dauerhaft mit
   * leerem Herz erscheinen. Deshalb wird einmal pro Cooldown-Fenster die echte Merkliste
   * abgerufen und der Cache darauf gesetzt. Nur was sich lokal während des Abrufs geändert
   * hat, bleibt bestehen – so verliert ein Klick nie gegen eine ältere Serverantwort.
   */
  let watchlistServerSyncInFlight = null;
  let watchlistServerSyncedAt = 0;
  const WATCHLIST_SERVER_SYNC_COOLDOWN_MS = 60000;

  /** null, wenn die Antwort keine glaubwürdige Merkliste ist (Wartungs-/Login-Seite o. Ä.). */
  function parseWatchlistIdsFromHtml(html) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const ids = new Set();
    doc.querySelectorAll('article a[href*="/s-anzeige/"]').forEach((link) => {
      const adId = parseAdIdFromHref(link.getAttribute("href"));
      if (adId) ids.add(adId);
    });
    if (ids.size) return ids;
    // Eine leere Liste gilt nur auf der echten Merkliste eines eingeloggten Nutzers.
    const isRealWatchlist =
      /merkliste/i.test(doc.title) &&
      !doc.querySelector('a[href*="/s-anzeige/"]') &&
      Boolean(doc.querySelector('[data-testid="logout-button"]'));
    return isRealWatchlist ? ids : null;
  }

  async function fetchServerWatchlistIds() {
    try {
      const res = await fetch("/m-merkliste.html", { credentials: "same-origin" });
      // Umleitung (z. B. zum Login) ist keine leere Merkliste.
      if (!res.ok || !new URL(res.url).pathname.startsWith("/m-merkliste")) return null;
      const html = await res.text();
      return parseWatchlistIdsFromHtml(html);
    } catch {
      return null;
    }
  }

  function reconcileKnownWatchlistIds(serverIds, knownBefore) {
    const local = loadKnownWatchlistIds();
    const next = new Set(serverIds);
    new Set([...local, ...knownBefore]).forEach((id) => {
      if (local.has(id) === knownBefore.has(id)) return;
      if (local.has(id)) next.add(id);
      else next.delete(id);
    });
    const changed = next.size !== local.size || [...next].some((id) => !local.has(id));
    if (changed) saveKnownWatchlistIds(next);
    return changed;
  }

  function refreshSearchWatchlistHeartButtons() {
    document.querySelectorAll(".ka-plus-watchlist-heart-btn").forEach((btn) => {
      if (btn.dataset.kaPlusHeartBusy === "1") return;
      const adId = btn.dataset.adid;
      if (!adId) return;
      const on = isAdKnownOnWatchlist(adId);
      if ((btn.dataset.kaPlusHeartOn === "1") !== on) setHeartButtonState(btn, on);
    });
  }

  function ensureServerWatchlistSynced() {
    if (watchlistServerSyncInFlight) return watchlistServerSyncInFlight;
    if (Date.now() - watchlistServerSyncedAt < WATCHLIST_SERVER_SYNC_COOLDOWN_MS) return null;
    const knownBefore = loadKnownWatchlistIds();
    watchlistServerSyncInFlight = fetchServerWatchlistIds()
      .then((serverIds) => {
        watchlistServerSyncedAt = Date.now();
        if (!serverIds) return;
        reconcileKnownWatchlistIds(serverIds, knownBefore);
        refreshSearchWatchlistHeartButtons();
      })
      .finally(() => {
        watchlistServerSyncInFlight = null;
      });
    return watchlistServerSyncInFlight;
  }

  function enhanceSearchCardsWithWatchlistHeart() {
    if (!isSearchPage()) return;
    if (loadSettings().searchWatchlistHeartEnabled === false) return;
    ensureServerWatchlistSynced();
    const cards = collectSearchListingCards();
    cards.forEach((card) => {
      if (card.querySelector(".ka-plus-watchlist-heart-btn")) return;
      const link = card.querySelector('a[href*="/s-anzeige/"]');
      const img = firstListingImage(card);
      if (!link || !img || !card.contains(img)) return;
      const adId = card.dataset.adid || parseAdIdFromHref(link.getAttribute("href") || "");
      if (!adId) return;

      card.dataset.kaPlusHeart = "1";
      const wrap = img.parentElement;
      if (!wrap) return;
      if (window.getComputedStyle(wrap).position === "static") wrap.style.position = "relative";

      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "ka-plus-watchlist-heart-btn";
      btn.dataset.adid = adId;
      setHeartButtonState(btn, isAdKnownOnWatchlist(adId));
      Object.assign(btn.style, {
        position: "absolute",
        right: "8px",
        top: "8px",
        transform: "none",
        width: "40px",
        height: "40px",
        minWidth: "40px",
        minHeight: "40px",
        aspectRatio: "1 / 1",
        boxSizing: "border-box",
        borderRadius: "50%",
        border: "none",
        background: "rgba(0,0,0,0.55)",
        cursor: "pointer",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        boxShadow: "0 2px 8px rgba(0,0,0,0.25)",
        zIndex: "5",
        padding: "0",
        lineHeight: "0",
        transition: "opacity 0.15s ease",
      });

      btn.addEventListener(
        "click",
        (ev) => {
          ev.preventDefault();
          ev.stopPropagation();
          onSearchCardHeartClick(btn, adId);
        },
        true
      );

      wrap.appendChild(btn);
    });
  }

  function syncSearchWatchlistHeartUi() {
    if (!isSearchPage()) return;
    const enabled = loadSettings().searchWatchlistHeartEnabled !== false;
    if (!enabled) {
      document.querySelectorAll(".ka-plus-watchlist-heart-btn").forEach((btn) => btn.remove());
      document.querySelectorAll("[data-ka-plus-heart='1']").forEach((card) => {
        delete card.dataset.kaPlusHeart;
      });
      return;
    }
    enhanceSearchCardsWithWatchlistHeart();
  }

  const TOP_BADGE_PURPLE = "#5A33AE";

  function isKaPlusTopBadgeSvg(svg) {
    if (!svg || svg.localName !== "svg") return false;
    const w = svg.getAttribute("width");
    const h = svg.getAttribute("height");
    const cls = svg.getAttribute("class") || "";
    const sizeMatch = w === "33" && h === "16";
    const posMatch = cls.includes("top-none") && cls.includes("right-none");
    if (!sizeMatch && !posMatch) return false;
    return Array.from(svg.querySelectorAll("path[fill]")).some((path) => {
      const fill = String(path.getAttribute("fill") || "").toUpperCase();
      return fill === TOP_BADGE_PURPLE;
    });
  }

  function collectSearchAdListItems() {
    const root =
      document.getElementById("srchrslt-adtable") ||
      document.getElementById("srchrslt-results");
    if (!root) return [];

    let items = Array.from(root.querySelectorAll('li[data-clickable="card"]'));
    if (!items.length) {
      items = Array.from(root.querySelectorAll("article"))
        .map((article) => article.closest("li"))
        .filter((li, i, arr) => li && arr.indexOf(li) === i);
    }
    return items;
  }

  function collectTopAdListItems() {
    const items = new Set();

    collectSearchAdListItems().forEach((li) => {
      if (li.classList.contains("is-topad") || li.classList.contains("badge-topad")) {
        items.add(li);
        return;
      }
      if (Array.from(li.querySelectorAll("svg")).some(isKaPlusTopBadgeSvg)) {
        items.add(li);
      }
    });

    return [...items];
  }

  function hideTopAdListItem(li) {
    li.setAttribute("data-ka-plus-top-hidden", "1");
    li.setAttribute("hidden", "");
    li.style.setProperty("display", "none", "important");
    li.style.setProperty("visibility", "hidden", "important");
    li.style.setProperty("height", "0", "important");
    li.style.setProperty("min-height", "0", "important");
    li.style.setProperty("margin", "0", "important");
    li.style.setProperty("padding", "0", "important");
    li.style.setProperty("overflow", "hidden", "important");
    li.style.setProperty("border", "0", "important");
  }

  function showTopAdListItem(li) {
    li.removeAttribute("data-ka-plus-top-hidden");
    li.removeAttribute("hidden");
    li.style.removeProperty("display");
    li.style.removeProperty("visibility");
    li.style.removeProperty("height");
    li.style.removeProperty("min-height");
    li.style.removeProperty("margin");
    li.style.removeProperty("padding");
    li.style.removeProperty("overflow");
    li.style.removeProperty("border");
  }

  function ensureHideTopAdsStylesheet() {
    const css =
      "html.ka-plus-hide-top-ads li[data-ka-plus-top-hidden] { display: none !important; visibility: hidden !important; height: 0 !important; min-height: 0 !important; margin: 0 !important; padding: 0 !important; overflow: hidden !important; border: 0 !important; }";
    let el = document.getElementById("ka-plus-hide-top-ads-style");
    if (!el) {
      el = document.createElement("style");
      el.id = "ka-plus-hide-top-ads-style";
      (document.head || document.documentElement).appendChild(el);
    }
    el.textContent = css;
  }

  function clearTopAdDomHideMarkers() {
    document.querySelectorAll("li[data-ka-plus-top-hidden]").forEach(showTopAdListItem);
  }

  function syncTopAdDomHide() {
    const on = loadSettings().hideTopAdsEnabled === true;
    if (!on) {
      clearTopAdDomHideMarkers();
      return;
    }
    collectTopAdListItems().forEach(hideTopAdListItem);
  }

  let topAdObserver = null;
  let topAdObserverRoot = null;

  function ensureTopAdObserver() {
    const root = document.getElementById("srchrslt-results");
    if (!root) return;
    if (topAdObserver && topAdObserverRoot === root) return;
    topAdObserver?.disconnect();
    topAdObserverRoot = root;
    topAdObserver = new MutationObserver(() => {
      if (loadSettings().hideTopAdsEnabled !== true) return;
      syncTopAdDomHide();
    });
    topAdObserver.observe(root, { childList: true, subtree: true });
  }

  function applyHideTopAdsStyle() {
    ensureHideTopAdsStylesheet();
    const on = loadSettings().hideTopAdsEnabled === true;
    document.documentElement.classList.toggle("ka-plus-hide-top-ads", on);
    ensureTopAdObserver();
    syncTopAdDomHide();
  }

  /* ---------------------------------------------------------------------------
   * Bild-Vorladen auf der Anzeigenseite
   *
   * Die native Galerie (Astro-Komponente, früher `.galleryimage-element`-Slides)
   * lädt weitere Bilder teils erst beim Weiterklicken. Wir laden die
   * URLs im Fenster [aktuell-1 … aktuell+N] per `new Image()` vor, damit der
   * Browser sie beim Durchklicken sofort aus dem Cache liefert. Native
   * DOM-Attribute bleiben unangetastet.
   * ------------------------------------------------------------------------- */
  const kaPlusPreloadedUrls = new Set();
  const kaPlusPreloadPending = new Map();
  let galleryPreloadObserver = null;
  let galleryPreloadTimer = 0;

  /** Bild-URLs in Galerie-Reihenfolge plus Index des gerade sichtbaren Bildes. */
  function getGalleryPreloadState() {
    const gallery = findAstroGallery(document);
    if (gallery) {
      const { island, urls } = gallery;
      const text = island.textContent || "";
      const m = text.match(/(\d+)\s*\/\s*(\d+)/); // Bildzähler, z. B. „3/15“
      const index = m && Number(m[2]) === urls.length ? Number(m[1]) - 1 : 0;
      return { urls, current: Math.min(Math.max(index, 0), Math.max(urls.length - 1, 0)) };
    }
    const slides = Array.from(document.querySelectorAll(".galleryimage-element"));
    return {
      urls: slides.map((slide) => {
        const img = slide.querySelector("img");
        return img?.getAttribute("src") || img?.getAttribute("data-imgsrc") || "";
      }),
      current: Math.max(
        0,
        slides.findIndex((slide) => slide.classList.contains("current"))
      ),
    };
  }

  function preloadImageUrl(url) {
    if (!url || url.startsWith("data:")) return;
    if (kaPlusPreloadedUrls.has(url) || kaPlusPreloadPending.has(url)) return;
    const img = new Image();
    const done = () => {
      kaPlusPreloadedUrls.add(url);
      kaPlusPreloadPending.delete(url);
    };
    img.onload = done;
    img.onerror = () => kaPlusPreloadPending.delete(url);
    kaPlusPreloadPending.set(url, img); // Referenz halten, bis der Request fertig ist
    img.src = url;
  }

  function runImagePreload() {
    const settings = loadSettings();
    if (!settings.imagePreloadEnabled || !isDetailPage()) return;
    const { urls, current } = getGalleryPreloadState();
    if (!urls.length) return;
    const count = normalizeImagePreloadCount(settings.imagePreloadCount);
    let start, end;
    if (count === 0) {
      // 0 = alle Bilder vorladen
      start = 0;
      end = urls.length - 1;
    } else {
      start = Math.max(0, current - 1); // ein Bild zurück
      end = Math.min(urls.length - 1, current + count); // N Bilder vorwärts
    }
    for (let i = start; i <= end; i++) {
      preloadImageUrl(urls[i]);
    }
  }

  function scheduleImagePreload() {
    clearTimeout(galleryPreloadTimer);
    galleryPreloadTimer = window.setTimeout(runImagePreload, 100);
  }

  function ensureGalleryPreloadObserver() {
    const settings = loadSettings();
    if (!settings.imagePreloadEnabled || !isDetailPage()) {
      if (galleryPreloadObserver) {
        galleryPreloadObserver.disconnect();
        galleryPreloadObserver = null;
      }
      return;
    }
    if (galleryPreloadObserver) return;
    const gallery =
      findAstroGallery(document)?.island ||
      document.querySelector(".vip-image-gallery, .j-gallery-image");
    if (!gallery) return; // Galerie noch nicht im DOM – späterer Refresh-Durchlauf hängt sich ein
    galleryPreloadObserver = new MutationObserver(() => {
      if (!loadSettings().imagePreloadEnabled) return;
      scheduleImagePreload();
    });
    galleryPreloadObserver.observe(gallery, {
      attributes: true,
      attributeFilter: ["class"],
      childList: true,
      characterData: true,
      subtree: true,
    });
  }

  function applyImagePreload() {
    ensureGalleryPreloadObserver();
    runImagePreload();
  }

  const KA_PLUS_UI_MUTATION_SELECTORS = [
    "#ka-enhanced-root",
    "#ka-plus-ad-tools",
    "#ka-plus-lightbox",
    "#ka-plus-price-conflict-dialog",
    ".ka-plus-card-note",
    ".ka-plus-price-badge",
    ".ka-plus-watchlist-extras",
    ".ka-plus-lupe-btn",
    ".ka-plus-watchlist-heart-btn",
  ];

  function nodeIsInsideKaPlusUi(node) {
    if (!(node instanceof Element)) return false;
    return KA_PLUS_UI_MUTATION_SELECTORS.some((sel) => node.matches(sel) || node.closest(sel));
  }

  /**
   * Entfernte Knoten hängen nicht mehr im Dokument und lassen sich nicht über closest()
   * zuordnen – maßgeblich ist daher das Ziel der Änderung. Außerhalb der eigenen UI zählt
   * nur reines Hinzufügen eigener Elemente; entfernt die Seite etwas von uns, muss ein
   * Refresh laufen.
   */
  function mutationsAreOnlyKaPlusUi(records) {
    if (!records.length) return false;
    return records.every((record) => {
      const target = record.target;
      if (nodeIsInsideKaPlusUi(target)) return true;
      if (record.removedNodes.length) return false;
      return Array.from(record.addedNodes).every(
        (node) =>
          nodeIsInsideKaPlusUi(node) ||
          (node instanceof Element && node.classList.contains("ka-plus-watchlist-card-wrap"))
      );
    });
  }

  function scheduleKaPlusRefresh() {
    clearTimeout(kaPlusRefreshTimer);
    kaPlusRefreshTimer = window.setTimeout(() => {
      injectAdNotesAndPdf(false);
      renderNotesOnListingCards();
      renderWatchlistPriceBadges();
      syncLupeUi();
      syncSearchWatchlistHeartUi();
      applyHideTopAdsStyle();
      applyImagePreload();
    }, 120);
  }

  function applyUiSettingsNow() {
    injectAdNotesAndPdf(true);
    renderNotesOnListingCards();
    renderWatchlistPriceBadges();
    syncLupeUi();
    syncSearchWatchlistHeartUi();
    applyHideTopAdsStyle();
    applyImagePreload();
  }

  /** Auf-/Zuklapp-Pfeil für die <summary>-Kategorietitel im Tools-Panel (Akkordeon). */
  const KA_TOOLS_CHEVRON_SVG = `<svg class="ka-tools-chevron" width="11" height="11" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M6 9l6 6 6-6" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"/></svg>`;

  function createPanel() {
    if (document.getElementById("ka-enhanced-root")) return;
    const settings = loadSettings();

    const root = document.createElement("div");
    root.id = "ka-enhanced-root";
    root.innerHTML = `
      <style>
        #ka-enhanced-root {
          position: relative;
          display: inline-flex;
          align-items: center;
          margin-left: 4px;
          /* unter der Vollbild-Galerie von kleinanzeigen.de (z-index 1800) bleiben */
          z-index: 1500;
          font-family: Arial, sans-serif;
          color: #222;
        }
        #ka-enhanced-open-btn {
          min-width: 72px;
          height: 64px;
          padding: 6px 10px 4px;
          border: none;
          background: transparent;
          color: #1d4b00;
          font-size: 14px;
          font-weight: 600;
          line-height: 1.1;
          cursor: pointer;
          display: inline-flex;
          flex-direction: column;
          align-items: center;
          justify-content: center;
          gap: 3px;
          box-shadow: inset 0 -4px 0 0 transparent;
          transition: box-shadow 0.15s ease, color 0.15s ease;
        }
        #ka-enhanced-open-btn:hover {
          box-shadow: inset 0 -4px 0 0 #326916;
        }
        #ka-enhanced-open-btn:focus-visible {
          outline: none;
          box-shadow: inset 0 -4px 0 0 #326916, 0 0 0 2px rgba(17, 17, 17, 0.35);
        }
        #ka-enhanced-open-btn .ka-tools-icon {
          width: 18px;
          height: 18px;
          border: 2px solid currentColor;
          border-radius: 50%;
          position: relative;
          box-sizing: border-box;
        }
        #ka-enhanced-open-btn .ka-tools-icon::before,
        #ka-enhanced-open-btn .ka-tools-icon::after {
          content: "";
          position: absolute;
          left: 50%;
          top: 50%;
          background: currentColor;
          transform: translate(-50%, -50%);
        }
        #ka-enhanced-open-btn .ka-tools-icon::before {
          width: 2px;
          height: 12px;
        }
        #ka-enhanced-open-btn .ka-tools-icon::after {
          width: 12px;
          height: 2px;
        }
        #ka-enhanced-open-btn .ka-tools-label {
          font-size: 13px;
          font-weight: 600;
          color: #1d4b00;
        }
        #ka-enhanced-panel {
          display: none;
          position: absolute;
          top: calc(100% + 8px);
          right: 0;
          min-width: 320px;
          max-width: min(360px, calc(100vw - 24px));
          max-height: min(78vh, 640px);
          overflow-y: auto;
          background: #fff;
          border: 1px solid #ddd;
          border-radius: 12px;
          padding: 10px;
          box-shadow: 0 8px 26px rgba(0,0,0,0.2);
        }
        #ka-enhanced-panel.open {
          display: block;
        }
        #ka-enhanced-panel h4 {
          margin: 0 0 10px;
          font-size: 14px;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
        }
        #ka-enhanced-saved-hint {
          font-size: 11px;
          font-weight: 600;
          color: #1d4b00;
          opacity: 0;
          transition: opacity 0.2s ease;
        }
        #ka-enhanced-saved-hint.visible {
          opacity: 1;
        }
        .ka-tools-category {
          margin: 0 0 12px;
          padding: 0 0 10px;
          border-bottom: 1px solid #eee;
        }
        .ka-tools-category:last-child {
          margin-bottom: 0;
          padding-bottom: 0;
          border-bottom: none;
        }
        .ka-tools-category-title {
          margin: 0 0 6px;
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.06em;
          text-transform: uppercase;
          color: #666;
          cursor: pointer;
          list-style: none;
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 8px;
          user-select: none;
        }
        .ka-tools-category-title::-webkit-details-marker {
          display: none;
        }
        .ka-tools-chevron {
          display: inline-flex;
          flex: none;
          transition: transform 0.15s ease;
        }
        .ka-tools-category[open] > .ka-tools-category-title .ka-tools-chevron {
          transform: rotate(180deg);
        }
        .ka-tools-category:not([open]) {
          padding-bottom: 0;
        }
        .ka-tools-category:not([open]) .ka-tools-category-title {
          margin-bottom: 0;
        }
        .ka-row {
          margin: 5px 0;
          font-size: 13px;
        }
        .ka-row label {
          display: flex;
          gap: 8px;
          align-items: center;
        }
        #ka-sort-select,
        #ka-watchlist-price-readd-mode {
          width: 100%;
          padding: 6px 8px;
          border-radius: 8px;
          border: 1px solid #ccc;
          box-sizing: border-box;
        }
        .ka-sort-row {
          display: flex;
          flex-direction: column;
          align-items: stretch;
          gap: 5px;
          margin-top: 0;
        }
        .ka-sort-row > label {
          display: block;
          margin: 0;
          line-height: 1.35;
        }
        #ka-sort-select:focus-visible,
        #ka-watchlist-price-readd-mode:focus-visible {
          outline: 2px solid #5b39c6;
          outline-offset: 0;
          box-shadow: none;
        }
        .ka-tools-sub {
          margin: 4px 0 0;
          padding: 2px 0 2px 12px;
          border-left: 3px solid #e8e8e8;
          transition: opacity 0.15s ease;
        }
        .ka-tools-sub > .ka-row {
          margin: 2px 0;
        }
        .ka-tools-sub.disabled {
          opacity: 0.5;
          pointer-events: none;
        }
        .ka-tools-sub.disabled label {
          color: #888;
          cursor: not-allowed;
        }
        .ka-tools-sub input[type="checkbox"],
        .ka-tools-category > .ka-row input[type="checkbox"] {
          accent-color: #1d4b00;
        }
        .ka-image-preload-count-row {
          display: flex;
          flex-direction: row;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .ka-image-preload-count-row > label {
          display: block;
          flex: 1;
          min-width: 0;
          margin: 0;
          line-height: 1.35;
        }
        #ka-image-preload-count {
          width: 72px;
          padding: 6px 8px;
          border-radius: 8px;
          border: 1px solid #ccc;
          box-sizing: border-box;
          font-size: 13px;
          text-align: center;
          flex-shrink: 0;
        }
        #ka-image-preload-count:focus-visible {
          outline: 2px solid #5b39c6;
          outline-offset: 0;
          box-shadow: none;
        }
        #ka-image-preload-count:disabled {
          background: #f5f5f5;
          color: #888;
          cursor: not-allowed;
        }
        .ka-tools-hint {
          margin: 6px 0 0;
          padding: 6px 8px;
          font-size: 11px;
          line-height: 1.45;
          color: #666;
          background: #f7f7f7;
          border-radius: 6px;
        }
      </style>
      <button id="ka-enhanced-open-btn" type="button" title="Kleinanzeigen Einstellungen">
        <span class="ka-tools-icon" aria-hidden="true"></span>
        <span class="ka-tools-label">Tools</span>
      </button>
      <div id="ka-enhanced-panel">
        <h4>Kleinanzeigen Tools<span id="ka-enhanced-saved-hint" role="status" aria-live="polite">Gespeichert ✓</span></h4>

        <details class="ka-tools-category" open>
          <summary class="ka-tools-category-title">Sortierung${KA_TOOLS_CHEVRON_SVG}</summary>
          <div class="ka-row">
            <label>
              <input id="ka-sort-enabled" type="checkbox" ${settings.autoSortEnabled ? "checked" : ""}>
              Standard-Sortierung automatisch setzen
            </label>
          </div>
          <div class="ka-row ka-sort-row">
            <label for="ka-sort-select">Gewünschte Sortierung</label>
            <select id="ka-sort-select">
              ${VALID_SORTS.map(
                (name) =>
                  `<option value="${name}" ${
                    settings.preferredSort === name ? "selected" : ""
                  }>${name}</option>`
              ).join("")}
            </select>
          </div>
        </details>

        <details class="ka-tools-category" open>
          <summary class="ka-tools-category-title">Anzeigenseiten${KA_TOOLS_CHEVRON_SVG}</summary>
          <div class="ka-row">
            <label>
              <input id="ka-ad-detail-extras-master" type="checkbox" ${settings.adDetailExtrasEnabled !== false ? "checked" : ""}>
              Notizen &amp; PDF aktivieren
            </label>
          </div>
          <div class="ka-tools-sub" id="ka-ad-detail-extras-sub">
            <div class="ka-row">
              <label>
                <input id="ka-notes-enabled" type="checkbox" ${settings.notesEnabled !== false ? "checked" : ""}>
                Notizenbereich anzeigen
              </label>
            </div>
            <div class="ka-row">
              <label>
                <input id="ka-pdf-enabled" type="checkbox" ${settings.pdfEnabled !== false ? "checked" : ""}>
                PDF speichern anzeigen
              </label>
            </div>
          </div>
        </details>

        <details class="ka-tools-category" open>
          <summary class="ka-tools-category-title">Merkliste${KA_TOOLS_CHEVRON_SVG}</summary>
          <div class="ka-tools-sub" id="ka-merkliste-sub">
            <div class="ka-row">
              <label>
                <input id="ka-watchlist-notes-enabled" type="checkbox" ${settings.watchlistNotesEnabled !== false ? "checked" : ""}>
                Notiz in Merkliste anzeigen
              </label>
            </div>
            <div class="ka-row">
              <label>
                <input id="ka-watchlist-price-save-enabled" type="checkbox" ${settings.watchlistPriceSaveEnabled !== false ? "checked" : ""}>
                Preis bei Merkliste speichern
              </label>
            </div>
            <div class="ka-row">
              <label>
                <input id="ka-watchlist-price-show-enabled" type="checkbox" ${settings.watchlistPriceShowEnabled !== false ? "checked" : ""}>
                Gespeicherten Preis anzeigen
              </label>
            </div>
            <div class="ka-row">
              <label>
                <input id="ka-watchlist-price-delete-on-remove" type="checkbox" ${settings.watchlistPriceDeleteOnRemove === true ? "checked" : ""}>
                Preis beim Entfernen löschen
              </label>
            </div>
            <div class="ka-row">
              <label>
                <input id="ka-watchlist-price-readd-prompt" type="checkbox" ${settings.watchlistPriceReAddPrompt !== false ? "checked" : ""}>
                Bei abweichendem Preis nachfragen
              </label>
            </div>
            <div class="ka-row ka-sort-row">
              <label for="ka-watchlist-price-readd-mode">Bei erneutem Hinzufügen</label>
              <select id="ka-watchlist-price-readd-mode">
                <option value="append" ${settings.watchlistPriceReAddMode !== "overwrite" ? "selected" : ""}>Verlauf anhängen</option>
                <option value="overwrite" ${settings.watchlistPriceReAddMode === "overwrite" ? "selected" : ""}>Überschreiben</option>
              </select>
            </div>
          </div>
        </details>

        <details class="ka-tools-category" open>
          <summary class="ka-tools-category-title">Suche${KA_TOOLS_CHEVRON_SVG}</summary>
          <div class="ka-row">
            <label>
              <input id="ka-lupe-enabled" type="checkbox" ${settings.lupeEnabled !== false ? "checked" : ""}>
              Lupe auf Kartenbildern anzeigen
            </label>
          </div>
          <div class="ka-row">
            <label>
              <input id="ka-search-watchlist-heart-enabled" type="checkbox" ${settings.searchWatchlistHeartEnabled !== false ? "checked" : ""}>
              Merken-Herz auf Kartenbildern anzeigen
            </label>
          </div>
          <div class="ka-row">
            <label>
              <input id="ka-hide-top-ads" type="checkbox" ${settings.hideTopAdsEnabled === true ? "checked" : ""}>
              TOP-Anzeigen ausblenden
            </label>
          </div>
        </details>

        <details class="ka-tools-category" open>
          <summary class="ka-tools-category-title">Bilder auf der Anzeigenseite${KA_TOOLS_CHEVRON_SVG}</summary>
          <div class="ka-row">
            <label>
              <input id="ka-image-preload-enabled" type="checkbox" ${settings.imagePreloadEnabled === true ? "checked" : ""}>
              Bilder der Anzeige vorab laden
            </label>
          </div>
          <div class="ka-tools-sub" id="ka-image-preload-sub">
            <div class="ka-row ka-image-preload-count-row">
              <label for="ka-image-preload-count">Anzahl vorzuladender Bilder</label>
              <input id="ka-image-preload-count" type="number" min="${IMAGE_PRELOAD_COUNT_MIN}" max="${IMAGE_PRELOAD_COUNT_MAX}" step="1" value="${normalizeImagePreloadCount(settings.imagePreloadCount)}" aria-describedby="ka-image-preload-hint">
            </div>
            <p class="ka-tools-hint" id="ka-image-preload-hint"><strong>0</strong> = alle Bilder &middot; zusätzlich wird jeweils ein Bild rückwärts geladen</p>
          </div>
        </details>
      </div>
    `;

    const headerAnchor = findHeaderAnchor();
    if (headerAnchor) {
      headerAnchor.insertAdjacentElement("afterend", root);
    } else {
      console.warn(
        "[Kleinanzeigen Plus] Tools-Button: „Meins“-Button im Header nicht gefunden – hänge Panel an document.body an. Hat kleinanzeigen.de das Markup geändert?"
      );
      document.body.appendChild(root);
    }

    const openBtn = root.querySelector("#ka-enhanced-open-btn");
    const panel = root.querySelector("#ka-enhanced-panel");
    const savedHint = root.querySelector("#ka-enhanced-saved-hint");
    let savedHintTimer = null;
    function showSavedFeedback() {
      if (!savedHint) return;
      savedHint.classList.add("visible");
      clearTimeout(savedHintTimer);
      savedHintTimer = window.setTimeout(() => savedHint.classList.remove("visible"), 1400);
    }
    const enabledInput = root.querySelector("#ka-sort-enabled");
    const adDetailExtrasMasterInput = root.querySelector("#ka-ad-detail-extras-master");
    const adDetailExtrasSub = root.querySelector("#ka-ad-detail-extras-sub");
    const merklisteSub = root.querySelector("#ka-merkliste-sub");
    const notesEnabledInput = root.querySelector("#ka-notes-enabled");
    const watchlistNotesEnabledInput = root.querySelector("#ka-watchlist-notes-enabled");
    const pdfEnabledInput = root.querySelector("#ka-pdf-enabled");
    const watchlistPriceSaveInput = root.querySelector("#ka-watchlist-price-save-enabled");
    const watchlistPriceShowInput = root.querySelector("#ka-watchlist-price-show-enabled");
    const watchlistPriceDeleteInput = root.querySelector("#ka-watchlist-price-delete-on-remove");
    const watchlistPriceReAddPromptInput = root.querySelector("#ka-watchlist-price-readd-prompt");
    const watchlistPriceReAddModeInput = root.querySelector("#ka-watchlist-price-readd-mode");
    const lupeEnabledInput = root.querySelector("#ka-lupe-enabled");
    const searchWatchlistHeartEnabledInput = root.querySelector("#ka-search-watchlist-heart-enabled");
    const hideTopAdsInput = root.querySelector("#ka-hide-top-ads");
    const imagePreloadEnabledInput = root.querySelector("#ka-image-preload-enabled");
    const imagePreloadSub = root.querySelector("#ka-image-preload-sub");
    const imagePreloadCountInput = root.querySelector("#ka-image-preload-count");
    const selectInput = root.querySelector("#ka-sort-select");

    function syncImagePreloadSubgroupUi() {
      const on = imagePreloadEnabledInput?.checked ?? false;
      if (imagePreloadSub) imagePreloadSub.classList.toggle("disabled", !on);
      if (imagePreloadCountInput) imagePreloadCountInput.disabled = !on;
    }
    syncImagePreloadSubgroupUi();

    function syncAdDetailExtrasSubgroupUi() {
      const on = adDetailExtrasMasterInput?.checked ?? true;
      if (adDetailExtrasSub) adDetailExtrasSub.classList.toggle("disabled", !on);
      if (merklisteSub) merklisteSub.classList.toggle("disabled", !on);
      if (notesEnabledInput) notesEnabledInput.disabled = !on;
      if (watchlistNotesEnabledInput) watchlistNotesEnabledInput.disabled = !on;
      if (pdfEnabledInput) pdfEnabledInput.disabled = !on;
      if (watchlistPriceSaveInput) watchlistPriceSaveInput.disabled = !on;
      if (watchlistPriceShowInput) watchlistPriceShowInput.disabled = !on;
      if (watchlistPriceDeleteInput) watchlistPriceDeleteInput.disabled = !on;
      if (watchlistPriceReAddPromptInput) watchlistPriceReAddPromptInput.disabled = !on;
      if (watchlistPriceReAddModeInput) watchlistPriceReAddModeInput.disabled = !on;
    }
    syncAdDetailExtrasSubgroupUi();

    function updatePanelMaxHeight() {
      const availableHeight = window.innerHeight - panel.getBoundingClientRect().top - 12;
      panel.style.maxHeight = Math.max(80, availableHeight) + "px";
    }

    function openPanel() {
      panel.classList.add("open");
      updatePanelMaxHeight();
      window.addEventListener("resize", updatePanelMaxHeight);
      window.addEventListener("scroll", updatePanelMaxHeight, { passive: true });
    }

    function closePanel() {
      panel.classList.remove("open");
      panel.style.maxHeight = "";
      window.removeEventListener("resize", updatePanelMaxHeight);
      window.removeEventListener("scroll", updatePanelMaxHeight);
    }

    openBtn.addEventListener("click", () => {
      if (panel.classList.contains("open")) closePanel();
      else openPanel();
    });
    document.addEventListener("click", (event) => {
      if (!root.contains(event.target)) closePanel();
    });
    // An root statt an panel, damit Escape auch direkt nach dem Öffnen per Klick auf
    // openBtn greift (der Fokus bleibt dort, panel ist nur ein Geschwisterelement).
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      closePanel();
      openBtn.focus();
    });
    enabledInput.addEventListener("change", () => {
      const next = loadSettings();
      next.autoSortEnabled = enabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      if (next.autoSortEnabled) applyPreferredSort(true);
    });
    adDetailExtrasMasterInput.addEventListener("change", () => {
      const next = loadSettings();
      next.adDetailExtrasEnabled = adDetailExtrasMasterInput.checked;
      saveSettings(next);
      showSavedFeedback();
      syncAdDetailExtrasSubgroupUi();
      applyUiSettingsNow();
    });
    notesEnabledInput.addEventListener("change", () => {
      const next = loadSettings();
      next.notesEnabled = notesEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    watchlistNotesEnabledInput.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistNotesEnabled = watchlistNotesEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    pdfEnabledInput.addEventListener("change", () => {
      const next = loadSettings();
      next.pdfEnabled = pdfEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    watchlistPriceSaveInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistPriceSaveEnabled = watchlistPriceSaveInput.checked;
      saveSettings(next);
      showSavedFeedback();
    });
    watchlistPriceShowInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistPriceShowEnabled = watchlistPriceShowInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    watchlistPriceDeleteInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistPriceDeleteOnRemove = watchlistPriceDeleteInput.checked;
      saveSettings(next);
      showSavedFeedback();
    });
    watchlistPriceReAddPromptInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistPriceReAddPrompt = watchlistPriceReAddPromptInput.checked;
      saveSettings(next);
      showSavedFeedback();
    });
    watchlistPriceReAddModeInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.watchlistPriceReAddMode =
        watchlistPriceReAddModeInput.value === "overwrite" ? "overwrite" : "append";
      saveSettings(next);
      showSavedFeedback();
    });
    lupeEnabledInput.addEventListener("change", () => {
      const next = loadSettings();
      next.lupeEnabled = lupeEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    searchWatchlistHeartEnabledInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.searchWatchlistHeartEnabled = searchWatchlistHeartEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyUiSettingsNow();
    });
    hideTopAdsInput.addEventListener("change", () => {
      const next = loadSettings();
      next.hideTopAdsEnabled = hideTopAdsInput.checked;
      saveSettings(next);
      showSavedFeedback();
      applyHideTopAdsStyle();
    });
    imagePreloadEnabledInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.imagePreloadEnabled = imagePreloadEnabledInput.checked;
      saveSettings(next);
      showSavedFeedback();
      syncImagePreloadSubgroupUi();
      applyImagePreload();
    });
    imagePreloadCountInput?.addEventListener("change", () => {
      const next = loadSettings();
      next.imagePreloadCount = normalizeImagePreloadCount(imagePreloadCountInput.value);
      saveSettings(next);
      showSavedFeedback();
      imagePreloadCountInput.value = String(next.imagePreloadCount);
      applyImagePreload();
    });
    selectInput.addEventListener("change", () => {
      const next = loadSettings();
      next.preferredSort = selectInput.value;
      saveSettings(next);
      showSavedFeedback();
      if (next.autoSortEnabled) applyPreferredSort(true);
    });
  }

  function setupObservers() {
    const observer = new MutationObserver((records) => {
      if (mutationsAreOnlyKaPlusUi(records)) return;
      if (!document.getElementById("ka-enhanced-root")) {
        createPanel();
      }
      scheduleKaPlusRefresh();
      if (!loadSettings().autoSortEnabled) return;
      clearTimeout(autoSortTimer);
      autoSortTimer = window.setTimeout(applyPreferredSort, 300);
    });
    observer.observe(document.body, { childList: true, subtree: true });
  }

  window.addEventListener("popstate", scheduleKaPlusRefresh);
  // „Zurück“ holt Seiten oft unverändert aus dem Cache des Browsers.
  window.addEventListener("pageshow", (ev) => {
    if (!ev.persisted) return;
    settingsCache = null;
    refreshSearchWatchlistHeartButtons();
    scheduleKaPlusRefresh();
    resumePendingWatchlistClicks();
  });

  createPanel();
  setupWatchlistPriceCapture();
  setupObservers();
  applyPreferredSort();
  applyHideTopAdsStyle();
  applyImagePreload();
  scheduleKaPlusRefresh();
  resumePendingWatchlistClicks();
})();
