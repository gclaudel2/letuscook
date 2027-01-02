/*
 * Zéro Blabla Cuisine — moteur d'extraction (côté navigateur, sans compilation)
 *
 *   1. Le relais Let Us Cook récupère le HTML de la page (le navigateur ne peut pas le faire seul : CORS)
 *   2. Ici, dans le navigateur : lecture du JSON-LD schema.org/Recipe → gratuit, ~90 % des blogs
 *   3. Seulement si 2 échoue : texte nettoyé envoyé au relais, qui appelle l'IA (clé gardée côté relais)
 *
 * Utilisation :  const { recipe, warnings } = await ZBC.extractRecipe("https://…");
 *                ZBC.formatIngredient(ingredient, portionsVoulues / recipe.servings)
 */
(function () {
  "use strict";

  // ── Configuration ──────────────────────────────────────────────
  const CONFIG = {
    // Adresse du relais Let Us Cook (normalement donnée par config.js)
    // Valeurs par défaut : celles de config.js (communes à tous), sinon à saisir dans les Réglages
    WORKER_URL: (window.ZBC_CONFIG && window.ZBC_CONFIG.WORKER_URL) || "https://letuscook.letusgeek.com/relais",
    MAX_AI_CHARS: 18000,
    MIN_TEXT_FOR_AI: 200,
  };
  // App iPhone publiée (App Store) : clé du relais fournie par l'app, et jamais d'IA
  const APP = (window.LUC_APP && typeof window.LUC_APP === "object") ? window.LUC_APP : null;
  // IA (apps et version web) : uniquement avec la clé Gemini personnelle de l'utilisateur (et son accord), jamais celle du relais
  const USER_AI_KEY = "zbc.userAiKey", USER_AI_CONSENT = "zbc.userAiConsent";
  function userAiKey() {
    try { return localStorage.getItem(USER_AI_CONSENT) === "oui" ? (localStorage.getItem(USER_AI_KEY) || "").trim() : ""; } catch { return ""; }
  }
  // Clé Gemini partagée par un membre d'un carnet partagé : la clé reste sur le relais, on présente seulement
  // ses identifiants du carnet (jamais la clé). Utilisée automatiquement sans clé personnelle, sauf si le membre
  // a choisi « Ne pas utiliser cette clé » (SHARED_AI_OFF = id du carnet refusé).
  const SHARED_AI = "zbc.sharedAi", SHARED_AI_OFF = "zbc.sharedAiOff";
  function sharedAi() {
    try {
      if (userAiKey()) return null;
      const v = JSON.parse(localStorage.getItem(SHARED_AI) || "null");
      if (!v || !v.id || !v.token || localStorage.getItem(SHARED_AI_OFF) === v.id) return null;
      return v;
    } catch { return null; }
  }
  const noAI = () => !userAiKey() && !sharedAi();

  // ── IA de l'iPhone (Apple Intelligence, sur l'appareil) : seulement dans l'app iPhone compatible ──
  let appleStatus = (APP && APP.appleAI) || (APP ? "oldApp" : "unsupported"); // oldApp : app iPhone d'avant l'IA de l'iPhone
  window.LUC_appleAIStatus = (st) => { appleStatus = st; };
  const appleAvailable = () => appleStatus === "available" && !!window.webkit?.messageHandlers?.letuscook;
  /** Analyses proposées dans l'onglet Analyser : sans IA, IA de l'iPhone (si dispo), Gemini (si clé / accès / relais) */
  const analysisModes = () => ["none", ...(appleAvailable() ? ["apple"] : []), ...(!noAI() ? ["gemini"] : [])];
  const ANALYSIS_KEY = "zbc.analysis";
  function analysisMode() {
    const modes = analysisModes();
    let m; try { m = localStorage.getItem(ANALYSIS_KEY); } catch { /* */ }
    // « Tesseract » gardé d'une ancienne version alors que ce téléphone a une IA et pas de clé Gemini : on repart de l'ordre automatique, une fois
    if (modes.includes("apple")) {
      try {
        if (!localStorage.getItem("zbc.analysis.auto")) { localStorage.setItem("zbc.analysis.auto", "1"); if (m === "none" && !modes.includes("gemini")) { localStorage.removeItem(ANALYSIS_KEY); m = null; } }
      } catch { /* */ }
    }
    if (m && modes.includes(m)) return m; // choix fait dans les réglages
    // Sinon, automatique : Gemini si une clé est là (personnelle ou partagée), puis l'IA du téléphone, puis Tesseract en secours
    return modes.includes("gemini") ? "gemini" : modes.includes("apple") ? "apple" : "none";
  }
  function setAnalysisMode(m) { try { localStorage.setItem(ANALYSIS_KEY, m); } catch { /* */ } }
  /** Choix enregistré dans les réglages, même s'il n'est pas encore utilisable (Gemini sans clé). */
  function analysisPref() { try { return localStorage.getItem(ANALYSIS_KEY) || ""; } catch { return ""; } }
  const appleWaiting = new Map();
  window.LUC_appleAIDone = (id, res) => { const w = appleWaiting.get(id); if (w) { appleWaiting.delete(id); w(res); } };
  /** Texte → recette brute (format des IA du relais) par le modèle de l'iPhone. 4 000 tokens au plus : on envoie la partie utile. */
  const LOCAL_AI = APP && APP.platform === "android" ? "IA du téléphone" : "IA de l'iPhone";
  const LOCAL_AI_MAX = (APP && APP.aiMaxChars) || 6000; // Gemini Nano (Android) : contexte plus court
  function appleAIRecipe(text, title = "", source = "page", max = LOCAL_AI_MAX) {
    let t = String(text || "");
    if (t.length > max) {
      const at = t.search(/ingr[ée]dients?/i);
      const start = at > 400 ? at - 300 : 0;
      t = t.slice(start, start + max);
    }
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { appleWaiting.delete(id); reject(new ExtractError("LLM_TIMEOUT", `L'${LOCAL_AI} met trop de temps.`)); }, 120000);
      appleWaiting.set(id, (res) => {
        clearTimeout(timer);
        if (res && res.ok) resolve(res.recipe || { found: false });
        else reject(new ExtractError((res && res.code) || "LLM_FAILED", (res && res.message) || `L'${LOCAL_AI} n'a pas pu lire cette recette.`));
      });
      window.webkit.messageHandlers.letuscook.postMessage({ type: "apple-ai", id, text: t, title: String(title || "").slice(0, 200), source });
    });
  }
  /**
   * Accord mets-vins et accompagnements par l'IA du téléphone (apps qui le savent : LUC_APP.aiPairing).
   * → { wines: [{ type, names, why }], noAlcohol, hasSide, sides: [] } ; lève une erreur sinon (la page se rabat sur les règles).
   */
  const localPairingReady = () => appleAvailable() && !!(APP && APP.aiPairing);
  function localPairing(recipe, brief = "", timeout = 45000) {
    if (!localPairingReady()) return Promise.reject(new ExtractError("UNAVAILABLE", "IA du téléphone indisponible."));
    const ings = (recipe.ingredients || []).map((i) => (typeof i === "string" ? i : i.raw || i.name || "")).filter(Boolean).slice(0, 30);
    // l'app ne transmet au modèle que ~1 500 caractères de « préparation » : le profil du plat passe en premier
    const b = String(brief || "").slice(0, 900);
    const steps = `${b ? `${b}\nPRÉPARATION : ` : ""}${(recipe.steps || []).map((x) => String((x && x.text) || x || "")).join(" ")}`.slice(0, 1480);
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { appleWaiting.delete(id); reject(new ExtractError("LLM_TIMEOUT", `L'${LOCAL_AI} met trop de temps.`)); }, timeout);
      appleWaiting.set(id, (res) => {
        clearTimeout(timer);
        const p = res && res.ok && res.pairing;
        if (p && Array.isArray(p.wines) && p.wines.length) resolve(p);
        else reject(new ExtractError((res && res.code) || "LLM_FAILED", (res && res.message) || "Pas de conseil."));
      });
      window.webkit.messageHandlers.letuscook.postMessage({ type: "ai-pairing", id, title: String(recipe.title || "").slice(0, 200), ingredients: ings, steps });
    });
  }
  /** Accord vin et accompagnement par Gemini (via le relais, avec la clé de l'utilisateur ou celle du carnet partagé). */
  async function geminiPairing(recipe, brief = "") {
    const ings = (recipe.ingredients || []).map((i) => (typeof i === "string" ? i : i.raw || i.name || "")).filter(Boolean).slice(0, 40);
    const steps = (recipe.steps || []).map((x) => String((x && x.text) || x || "")).join(" ").slice(0, 2500);
    const res = await callWorker("/accord", { title: String(recipe.title || "").slice(0, 200), ingredients: ings, steps, brief: String(brief || "").slice(0, 900) });
    if (!res || !res.pairing || !Array.isArray(res.pairing.wines) || !res.pairing.wines.length) throw new ExtractError("LLM_FAILED", "Pas de conseil.");
    return res.pairing;
  }
  /** Avec l'IA de l'iPhone ; texte trop long → nouvel essai plus court. */
  async function appleRecipeFrom(text, title, source) {
    try { return await appleAIRecipe(text, title, source); }
    catch (err) { if (err.code === "TOO_LONG") return appleAIRecipe(text, title, source, Math.round(LOCAL_AI_MAX * 0.58)); throw err; }
  }
  const WORKER_URL_KEY = "zbc.workerUrl"; // ancien réglage (adresse du relais saisie à la main) : n'est plus utilisé
  try { localStorage.removeItem(WORKER_URL_KEY); } catch { /* */ }

  function readSetting(key) {
    try { return localStorage.getItem(key) || ""; } catch { return ""; }
  }

  /** Adresse du relais : fixée par config.js, ni visible ni modifiable dans l'appli ; "" si pas encore configurée. */
  function getWorkerUrl() {
    const url = CONFIG.WORKER_URL.trim().replace(/\/+$/, "");
    return /VOTRE-COMPTE/.test(url) ? "" : url;
  }

  class ExtractError extends Error {
    constructor(code, message) {
      super(message);
      this.name = "ExtractError";
      this.code = code;
    }
  }

  // ── Pages lues par le téléphone ─────────────────────────────────
  // Certains sites (protection anti-robots, ex. Cloudflare) refusent le relais, installé chez un hébergeur, mais
  // acceptent un vrai navigateur. Dans les apps iPhone et Android, la page est alors lue par le téléphone lui-même
  // (vue web invisible) et la recette en est extraite ici, comme d'habitude. Les sites concernés sont retenus : la
  // fois suivante, le téléphone les lit directement.
  const PHONE_HOSTS_KEY = "zbc.phoneHosts";
  const pageWaiting = new Map();
  window.LUC_pageDone = (id, res) => { const w = pageWaiting.get(id); if (w) { pageWaiting.delete(id); w(res); } };
  const canPhoneFetch = () => !!(APP && APP.pageFetch && window.webkit?.messageHandlers?.letuscook);
  function phoneHosts() { try { const v = JSON.parse(localStorage.getItem(PHONE_HOSTS_KEY) || "[]"); return Array.isArray(v) ? v : []; } catch { return []; } }
  function rememberPhoneHost(host) {
    if (!host) return;
    try { localStorage.setItem(PHONE_HOSTS_KEY, JSON.stringify([host, ...phoneHosts().filter((h) => h !== host)].slice(0, 60))); } catch { /* */ }
  }
  let phoneBusy = 0; const phoneQueue = [];   // 2 pages à la fois au plus (vues web invisibles)
  function phoneFetch(url) {
    return new Promise((resolve, reject) => {
      const run = () => {
        phoneBusy++;
        const id = "p" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
        const end = () => { phoneBusy--; const next = phoneQueue.shift(); if (next) next(); };
        const timer = setTimeout(() => { pageWaiting.delete(id); end(); reject(new ExtractError("FETCH_FAILED", "Le site met trop de temps à répondre.")); }, 32000);
        pageWaiting.set(id, (res) => {
          clearTimeout(timer); end();
          if (res && res.ok && typeof res.html === "string" && res.html.length > 500) resolve({ html: res.html, finalUrl: res.finalUrl || url, via: "phone" });
          else reject(new ExtractError("FETCH_FAILED", "Ce site refuse aussi la lecture depuis le téléphone."));
        });
        window.webkit.messageHandlers.letuscook.postMessage({ type: "fetch-page", id, url });
      };
      phoneBusy < 2 ? run() : phoneQueue.push(run);
    });
  }
  /** Page web → { html, finalUrl } : par le relais, sinon (site qui le refuse) par le téléphone dans les apps. */
  async function fetchPage(url) {
    let host = ""; try { host = new URL(url).hostname; } catch { /* */ }
    if (canPhoneFetch() && phoneHosts().includes(host)) {
      try { return await phoneFetch(url); } catch { /* le site a peut-être changé : on retente par le relais */ }
    }
    try {
      return await callWorker("/page", { url });
    } catch (err) {
      if (err?.code !== "FETCH_FAILED") throw err;
      if (!canPhoneFetch()) {
        if (/bloque|refuse/i.test(err.message || "")) err.message += " Dans l'app Let Us Cook (iPhone, Android), ces pages sont lues par le téléphone.";
        throw err;
      }
      let page;
      try { page = await phoneFetch(url); } catch { throw err; }
      rememberPhoneHost(host);
      return page;
    }
  }

  // ── Ingrédients : analyse + recalcul ───────────────────────────
  const UNICODE_FRACTIONS = {
    "½": "1/2", "⅓": "1/3", "⅔": "2/3", "¼": "1/4", "¾": "3/4",
    "⅕": "1/5", "⅙": "1/6", "⅚": "5/6", "⅛": "1/8", "⅜": "3/8", "⅝": "5/8", "⅞": "7/8",
  };

  const UNITS = [
    ["kg", "kilogrammes?|kilos?|kg"],
    ["mg", "milligrammes?|mg"],
    ["g", "grammes?|gr\\.?|g"],
    ["ml", "millilitres?|ml"],
    ["cl", "centilitres?|cl"],
    ["dl", "décilitres?|decilitres?|dl"],
    ["l", "litres?|l"],
    ["c. à soupe", "cuill[eè]res?\\s+à\\s+soupe|cuill?\\.\\s*à\\s*soupe|c\\.\\s*à\\s*s(?:oupe)?\\.?|c\\.à\\.s\\.?|càs|cas|cs|tbsp\\.?|tablespoons?"],
    ["c. à café", "cuill[eè]res?\\s+à\\s+café|cuill?\\.\\s*à\\s*café|c\\.\\s*à\\s*c(?:afé)?\\.?|c\\.à\\.c\\.?|càc|cac|cc|tsp\\.?|teaspoons?"],
    ["tasse", "tasses?|cups?"], ["verre", "verres?"], ["bol", "bols?"], ["pincée", "pincées?"],
    ["sachet", "sachets?"], ["tranche", "tranches?"], ["gousse", "gousses?"], ["brin", "brins?"],
    ["botte", "bottes?"], ["bouquet", "bouquets?"], ["feuille", "feuilles?"], ["boîte", "bo[iî]tes?"],
    ["pot", "pots?"], ["poignée", "poignées?"], ["noix", "noix"], ["noisette", "noisettes?"],
    ["filet", "filets?"], ["morceau", "morceaux?"], ["cube", "cubes?"], ["bâton", "b[aâ]tons?"],
    ["oz", "oz"], ["lb", "lbs?"],
  ];
  const UNIT_PATTERNS = UNITS.slice()
    .sort((a, b) => b[1].length - a[1].length)
    .map(([canonical, p]) => ({ canonical, re: new RegExp(`^(?:${p})(?=$|[\\s,;:()])`, "i") }));

  // Fraction avant entier/décimal, sinon "1/2" serait lu "1"
  const NUM = "\\d+\\s+\\d+\\/\\d+|\\d+\\/\\d+|\\d+(?:[.,]\\d+)?";
  const QTY_RE = new RegExp(`^(?:env(?:iron|\\.)?\\s+|about\\s+)?(${NUM})(?:(?:\\s*[-–]\\s*|\\s+(?:à|ou|to)\\s+)(${NUM}))?`, "i");

  const METRIC_UNITS = new Set(["g", "kg", "mg", "ml", "cl", "dl", "l", "oz", "lb"]);
  const COUNTABLE_UNITS = new Set(["gousse", "tranche", "filet", "morceau", "cube", "feuille", "brin", "botte",
    "bouquet", "pot", "sachet", "boîte", "noix", "noisette", "bâton"]);
  const FRACTION_GLYPHS = [[0, ""], [1 / 4, "¼"], [1 / 3, "⅓"], [1 / 2, "½"], [2 / 3, "⅔"], [3 / 4, "¾"], [1, ""]];
  const HALF_GLYPHS = [[0, ""], [1 / 2, "½"], [1, ""]];

  function normalizeRaw(input) {
    let s = String(input).replace(/ | /g, " ");
    s = s.replace(/(\d)?\s*([½⅓⅔¼¾⅕⅙⅚⅛⅜⅝⅞])/g, (_m, d, f) => (d ? `${d} ${UNICODE_FRACTIONS[f]}` : UNICODE_FRACTIONS[f]));
    s = s.replace(/^[\s•·*▪◦–-]+/, "");
    return s.replace(/\s+/g, " ").trim();
  }

  function parseNumber(token) {
    const t = token.trim();
    const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(t);
    if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
    const frac = /^(\d+)\/(\d+)$/.exec(t);
    if (frac) return Number(frac[2]) === 0 ? NaN : Number(frac[1]) / Number(frac[2]);
    return Number(t.replace(",", "."));
  }

  /** → { raw, quantity, quantityMax, unit, rest, name } */
  function parseIngredient(input) {
    const raw = normalizeRaw(input);
    const base = { raw, quantity: null, quantityMax: null, unit: null, rest: raw, name: raw };
    const q = QTY_RE.exec(raw);
    if (!q) return base;

    const quantity = parseNumber(q[1]);
    const quantityMax = q[2] ? parseNumber(q[2]) : null;
    if (!Number.isFinite(quantity) || quantity <= 0) return base;
    const rest = raw.slice(q[0].length).trim();
    if (!rest) return base;

    let unit = null;
    let name = rest;
    for (const { canonical, re } of UNIT_PATTERNS) {
      const m = re.exec(rest);
      if (!m) continue;
      const after = rest.slice(m[0].length).replace(/^\s*(?:de\s+|d['’]\s*|of\s+)/i, "").replace(/^[\s,;:]+/, "").trim();
      if (after) { unit = canonical; name = after; } // "3 noix" : rien derrière → c'est le nom
      break;
    }
    return {
      raw, quantity,
      quantityMax: quantityMax && Number.isFinite(quantityMax) && quantityMax > quantity ? quantityMax : null,
      unit, rest, name,
    };
  }

  function formatDecimal(n, maxDecimals) {
    const f = 10 ** maxDecimals;
    return String(Math.round(n * f) / f).replace(".", ",");
  }

  /** Arrondi "de cuisine" : 5 g près, cuillères au ¼, pièces au ½. */
  function formatQuantity(value, unit) {
    if (!Number.isFinite(value) || value <= 0) return "";
    if (unit && METRIC_UNITS.has(unit)) {
      if (value >= 100) return formatDecimal(Math.round(value / 5) * 5, 0);
      if (value >= 10) return formatDecimal(value, 0);
      return formatDecimal(value, 1);
    }
    if (value >= 10) return formatDecimal(value, 0);
    const glyphs = unit == null || COUNTABLE_UNITS.has(unit) ? HALF_GLYPHS : FRACTION_GLYPHS;
    let whole = Math.floor(value);
    const frac = value - whole;
    let best = glyphs[0];
    for (const c of glyphs) if (Math.abs(c[0] - frac) < Math.abs(best[0] - frac)) best = c;
    if (best[0] === 1) { whole += 1; best = glyphs[0]; }
    if (whole === 0 && !best[1]) return glyphs === HALF_GLYPHS ? "½" : "¼";
    return `${whole > 0 ? whole : ""}${best[1]}`;
  }

  function formatIngredient(ing, factor) {
    if (ing.quantity == null || factor === 1) return ing.raw;
    const q = formatQuantity(ing.quantity * factor, ing.unit);
    const max = ing.quantityMax != null ? formatQuantity(ing.quantityMax * factor, ing.unit) : "";
    return `${q}${max && max !== q ? `–${max}` : ""} ${ing.rest}`;
  }

  // ── Normalisation schema.org ───────────────────────────────────
  const ISO_DURATION = /^P(?:(\d+(?:[.,]\d+)?)Y)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)W)?(?:(\d+(?:[.,]\d+)?)D)?(?:T(?:(\d+(?:[.,]\d+)?)H)?(?:(\d+(?:[.,]\d+)?)M)?(?:(\d+(?:[.,]\d+)?)S)?)?$/i;
  const num = (s) => (s ? Number(String(s).replace(",", ".")) : 0);

  /** "PT1H30M" → 90, "1h30" → 90, "45 min" → 45 ; null si absent ou nul */
  function parseDuration(value) {
    if (value == null || value === "") return null;
    if (Array.isArray(value)) return parseDuration(value[0]);
    if (typeof value === "number") return value > 0 ? Math.round(value) : null;
    const s = String(value).trim();
    const iso = ISO_DURATION.exec(s);
    if (iso && s.length > 1) {
      const [, , , w, d, h, m, sec] = iso;
      const t = num(w) * 7 * 1440 + num(d) * 1440 + num(h) * 60 + num(m) + num(sec) / 60;
      return t > 0 ? Math.round(t) : null;
    }
    const hm = /(\d+)\s*h\s*(\d{1,2})(?!\d)/i.exec(s);
    if (hm) return Number(hm[1]) * 60 + Number(hm[2]);
    const hours = /(\d+(?:[.,]\d+)?)\s*h(?:eures?|ours?|rs?)?(?![a-z])/i.exec(s);
    const mins = /(\d+)\s*(?:min(?:utes?|s)?|mn)(?![a-z])/i.exec(s);
    if (hours || mins) {
      const t = num(hours && hours[1]) * 60 + num(mins && mins[1]);
      return t > 0 ? Math.round(t) : null;
    }
    return /^\d+$/.test(s) && Number(s) > 0 ? Number(s) : null;
  }

  function parseServings(value) {
    const values = (Array.isArray(value) ? value : [value]).filter((v) => v != null && v !== "");
    let servings = null;
    let yieldText;
    for (const v of values) {
      if (typeof v === "number" && servings == null && v > 0) servings = Math.round(v);
      if (typeof v === "string") {
        const text = v.replace(/\s+/g, " ").trim();
        if (!yieldText && /[a-zà-ÿ]/i.test(text)) yieldText = text;
        const m = /\d+/.exec(text);
        if (m && servings == null && Number(m[0]) > 0) servings = Number(m[0]);
      }
    }
    if (servings != null && servings > 100) servings = null;
    return { servings, yieldText };
  }

  function pickImageUrl(value, baseUrl) {
    if (value == null) return undefined;
    if (Array.isArray(value)) {
      for (const v of value) { const u = pickImageUrl(v, baseUrl); if (u) return u; }
      return undefined;
    }
    let c = value;
    if (typeof value === "object") c = value.url || value.contentUrl || value["@id"];
    if (typeof c !== "string" || !c.trim()) return undefined;
    try {
      const u = new URL(c.trim(), baseUrl);
      return /^https?:$/.test(u.protocol) ? u.toString() : undefined;
    } catch { return undefined; }
  }

  function schemaTypes(value) {
    return (Array.isArray(value) ? value : [value])
      .filter((t) => typeof t === "string")
      .map((t) => t.trim().replace(/^.*[/:#]/, ""));
  }

  /** Balises + entités (y compris double-encodées), retours ligne conservés. Aucun script exécuté. */
  function cleanText(input) {
    if (input == null) return "";
    let s = String(input);
    for (let pass = 0; pass < 2 && /[<&]/.test(s); pass++) {
      s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(?:p|li|div|h[1-6]|tr)>/gi, "\n");
      s = new DOMParser().parseFromString(`<body>${s}</body>`, "text/html").body.textContent || "";
    }
    return s.replace(/ | /g, " ").replace(/[ \t\f\v]+/g, " ").replace(/ *\n\s*/g, "\n").trim();
  }
  const cleanInline = (v) => cleanText(v).replace(/\s*\n\s*/g, " ").trim();

  // ── JSON-LD ────────────────────────────────────────────────────
  const MAX_DEPTH = 12;

  function safeJsonParse(raw) {
    const text = String(raw).trim().replace(/^<!--|-->$/g, "").replace(/^\s*\/\/\s*<!\[CDATA\[|\/\/\s*\]\]>\s*$/g, "").trim();
    if (!text) return undefined;
    try { return JSON.parse(text); } catch { /* on tente une réparation */ }
    try { return JSON.parse(text.replace(/[\u0000-\u001f]+/g, " ").replace(/,\s*([}\]])/g, "$1")); }
    catch { return undefined; }
  }

  function collectRecipes(node, out, depth) {
    if (node == null || depth > MAX_DEPTH || typeof node !== "object") return;
    if (Array.isArray(node)) { node.forEach((n) => collectRecipes(n, out, depth + 1)); return; }
    if (schemaTypes(node["@type"]).includes("Recipe")) out.push(node);
    for (const v of Object.values(node)) if (v && typeof v === "object") collectRecipes(v, out, depth + 1);
  }

  function findJsonLdRecipes(doc) {
    const found = [];
    doc.querySelectorAll('script[type*="ld+json" i]').forEach((el) => {
      const parsed = safeJsonParse(el.textContent || "");
      if (parsed !== undefined) collectRecipes(parsed, found, 0);
    });
    return found;
  }

  const countList = (v) => (Array.isArray(v) ? v.length : v ? 1 : 0);
  const score = (o) => countList(o.recipeIngredient || o.ingredients) * 2 + countList(o.recipeInstructions);
  const pickBestCandidate = (list) => list.reduce((best, c) => (score(c) > score(best) ? c : best));

  const STEP_NUMBERING = /^(?:(?:étape|etape|step)\s*\d+\s*[.):–-]?|\d{1,2}\s*[.)]|\d{1,2}\s*[:–-]\s+)\s*/i;

  function flattenInstructions(value, section, depth = 0) {
    if (value == null || depth > MAX_DEPTH) return [];
    if (typeof value === "string") {
      return cleanText(value).split(/\n+/)
        .map((l) => l.replace(STEP_NUMBERING, "").trim())
        .filter((l) => l.length > 1)
        .map((text) => ({ text, section }));
    }
    if (Array.isArray(value)) return value.flatMap((v) => flattenInstructions(v, section, depth + 1));
    if (typeof value !== "object") return [];
    if (value.itemListElement != null) { // HowToSection / ItemList
      const name = schemaTypes(value["@type"]).includes("HowToSection") ? cleanInline(value.name) || section : section;
      return flattenInstructions(value.itemListElement, name, depth + 1);
    }
    const text = cleanText(value.text ?? value.description ?? value.name ?? "").replace(STEP_NUMBERING, "").trim();
    return text ? [{ text, section }] : [];
  }

  function toStringList(v) {
    if (v == null) return [];
    if (typeof v === "string") return cleanText(v).split(/\n+/);
    if (Array.isArray(v)) return v.flatMap(toStringList);
    if (typeof v === "object") return toStringList(v.text ?? v.name);
    return [String(v)];
  }

  function totalOf(prep, cook, total) {
    return total ?? (prep != null || cook != null ? (prep || 0) + (cook || 0) : null);
  }

  function jsonLdToRecipe(node, sourceUrl, meta) {
    const steps = flattenInstructions(node.recipeInstructions, undefined)
      .filter((s, i, arr) => i === 0 || s.text !== arr[i - 1].text);
    const prepTimeMin = parseDuration(node.prepTime);
    const cookTimeMin = parseDuration(node.cookTime);
    const { servings, yieldText } = parseServings(node.recipeYield ?? node.yield);
    const description = cleanInline(node.description) || meta.description;
    return {
      title: cleanInline(node.name) || meta.title || "Recette sans titre",
      description: description ? description.slice(0, 300) : undefined,
      image: pickImageUrl(node.image, sourceUrl) || meta.image,
      sourceUrl, siteName: meta.siteName,
      servings, yieldText, prepTimeMin, cookTimeMin,
      totalTimeMin: totalOf(prepTimeMin, cookTimeMin, parseDuration(node.totalTime)),
      ingredients: toStringList(node.recipeIngredient ?? node.ingredients).map(cleanInline).filter(Boolean).map(parseIngredient),
      steps,
      rating: parseRating(node.aggregateRating),
      calories: parseCalories(node.nutrition),
      difficulty: normalizeDifficulty(findDifficultyValue(node)),
      extractedVia: "jsonld",
      extractedAt: new Date().toISOString(),
    };
  }


  // ── Infos de choix : note, calories, difficulté ────────────────
  function parseRating(r) {
    if (!r || typeof r !== "object") return undefined;
    if (Array.isArray(r)) return parseRating(r[0]);
    const value = Number(String(r.ratingValue ?? "").replace(",", "."));
    const best = Number(String(r.bestRating ?? 5).replace(",", ".")) || 5;
    const count = parseInt(String(r.ratingCount ?? r.reviewCount ?? "0").replace(/\D/g, ""), 10) || 0;
    if (!Number.isFinite(value) || value <= 0) return undefined;
    return { value: Math.round((value / best) * 5 * 10) / 10, count };
  }

  function parseCalories(n) {
    if (!n || typeof n !== "object") return undefined;
    const m = /(\d+(?:[.,]\d+)?)/.exec(String(n.calories ?? ""));
    const kcal = m ? Math.round(Number(m[1].replace(",", "."))) : 0;
    return kcal > 0 && kcal < 5000 ? kcal : undefined;
  }

  /** Propriété non standard parfois présente : "difficulty", "recipeDifficulty"… */
  function findDifficultyValue(node) {
    for (const [k, v] of Object.entries(node || {})) {
      if (/difficult/i.test(k) && (typeof v === "string" || typeof v === "number")) return String(v);
    }
    return undefined;
  }

  const DIFFICULTY_LEVELS = [
    [/tr[eè]s\s*facile|very\s*easy|d[ée]butant/i, "Très facile"],
    [/facile|easy|simple/i, "Facile"],
    [/moyen|interm[ée]diaire|medium|confirm/i, "Moyenne"],
    [/tr[eè]s\s*difficile|expert/i, "Difficile"],
    [/difficile|hard|[ée]lev[ée]|avanc/i, "Difficile"],
  ];
  function normalizeDifficulty(text) {
    if (!text) return undefined;
    const t = String(text).trim();
    if (/^[1-5]$/.test(t)) return ["Très facile", "Facile", "Moyenne", "Difficile", "Difficile"][Number(t) - 1];
    for (const [re, label] of DIFFICULTY_LEVELS) if (re.test(t)) return label;
    return undefined;
  }

  /** Difficulté affichée sur la page (pas dans schema.org) : éléments "difficulty", ou "Difficulté : facile". */
  function findDifficultyInPage(doc) {
    for (const el of doc.querySelectorAll('[class*="difficult" i], [id*="difficult" i], [data-difficulty]')) {
      const own = el.getAttribute("data-difficulty") || normSpace(el.textContent);
      const txt = own && own.length <= 40 ? own : el.parentElement && normSpace(el.parentElement.textContent).length <= 60 ? normSpace(el.parentElement.textContent) : "";
      const d = normalizeDifficulty(txt.replace(/difficult[ée]\s*:?/i, ""));
      if (d) return d;
    }
    const m = /(?:difficult[ée]|niveau)\s*:?\s*(tr[eè]s facile|facile|moyenne?|interm[ée]diaire|difficile|[ée]lev[ée]e?)/i.exec(normSpace(doc.body ? doc.body.textContent : ""));
    return m ? normalizeDifficulty(m[1]) : undefined;
  }


  // ── Recettes de chefs ──────────────────────────────────────────
  /** Minuscules sans accents (comparaisons de texte). */
  const fold = (s) => String(s || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/œ/g, "oe").replace(/æ/g, "ae");
  /* Grands chefs (étoilés Michelin, Meilleurs Ouvriers de France, pâtissiers renommés). */
  const CHEFS = [
    "Paul Bocuse", "Alain Ducasse", "Joël Robuchon", "Pierre Gagnaire", "Alain Passard", "Guy Savoy", "Anne-Sophie Pic",
    "Hélène Darroze", "Yannick Alléno", "Thierry Marx", "Michel Guérard", "Georges Blanc", "Régis Marcon", "Jacques Marcon",
    "Michel Bras", "Sébastien Bras", "Marc Veyrat", "Emmanuel Renaut", "Jean Sulpice", "Glenn Viel", "Mauro Colagreco",
    "Arnaud Lallement", "Arnaud Donckele", "Christopher Coutanceau", "Olivier Nasti", "Michel Troisgros", "César Troisgros",
    "Alexandre Mazzia", "Eric Fréchon", "Éric Fréchon", "Christian Le Squer", "Jean-François Piège", "Christian Constant",
    "Philippe Etchebest", "Cyril Lignac", "Mory Sacko", "Stéphanie Le Quellec", "Amandine Chaignot", "Julia Sedefdjian",
    "Dominique Crenn", "Georgiana Viou", "Nadia Sammut", "Fanny Rey", "Jacques Maximin", "Bernard Loiseau", "Patrick Bertron",
    "Paul Haeberlin", "Marc Haeberlin", "Jean-Georges Klein", "Gilles Goujon", "Jean-Luc Rabanel", "Gérald Passédat",
    "Edouard Loubet", "Édouard Loubet", "Pascal Barbot", "David Toutain", "Eric Pras", "Éric Pras", "Michel Sarran",
    "Guillaume Gomez", "Jean-Pierre Coffe", "Frédéric Anton", "Philippe Faure-Brac", "Akrame Benallal", "Pierre Sang",
    "Juan Arbelaez", "Norbert Tarayre", "Jean-François Mallet", "Hugo Roellinger", "Olivier Roellinger", "Christophe Hay",
    "Alexandre Couillon", "Jean-André Charial", "Romain Meder", "Paul Pairet", "Gordon Ramsay", "Massimo Bottura",
    "Ferran Adrià", "Heston Blumenthal", "Yotam Ottolenghi", "Jamie Oliver",
    // Pâtissiers
    "Pierre Hermé", "Christophe Michalak", "Cédric Grolet", "Philippe Conticini", "Christophe Felder", "Christophe Adam",
    "Jean-Paul Hévin", "Pierre Marcolini", "Yann Couvreur", "Nina Métayer", "Claire Heitzler", "Jessica Préalpato",
    "Nicolas Paciello", "François Perret", "Pierre Lecoq", "Gaston Lenôtre", "Philippe Urraca", "Jacques Génin",
    "Patrick Roger", "Sébastien Gaudard", "Fabrice Le Bourdat", "Arnaud Larher", "Gontran Cherrier", "Eric Kayser",
  ];
  const chefKey = (n) => fold(n).replace(/[-\s]+/g, " ").trim();
  const CHEF_INDEX = new Map(CHEFS.map((n) => [chefKey(n), n]));
  const CHEF_RE = new RegExp(`(?:^|[^a-z])(${[...CHEF_INDEX.keys()].map((k) => k.replace(/ /g, "[\\s-]+")).join("|")})(?![a-z])`);

  function authorNames(a) {
    if (!a) return [];
    if (typeof a === "string") return [a];
    if (Array.isArray(a)) return a.flatMap(authorNames);
    if (typeof a === "object") return authorNames(a.name);
    return [];
  }
  /** "… du chef Jean Dupont" → "Jean Dupont" */
  const CHEF_IN_TITLE = /\bchefs?\s+(?:étoilé\s+|pâtissier\s+)?([A-ZÀ-Ý][\wà-ÿ'’-]+(?:\s+(?:de\s+|le\s+|la\s+)?[A-ZÀ-Ý][\wà-ÿ'’-]+){1,2})/;

  /** Nom du chef de la recette, s'il est connu ; sinon undefined. */
  function detectChef(node, doc, meta) {
    const authors = authorNames(node && node.author).map(normSpace).filter(Boolean);
    const h1 = normSpace(doc.querySelector("h1")?.textContent);
    const intro = normSpace((doc.querySelector("article, main, [role=main]") || doc.body || doc.documentElement).textContent).slice(0, 1500);
    // 1. Nom connu dans l'auteur, le titre, la description ou le début de l'article
    for (const text of [authors.join(" "), node && node.name, h1, meta.title, node && node.description, meta.description, intro]) {
      const m = CHEF_RE.exec(fold(text || "").replace(/[-\s]+/g, " "));
      if (m) return CHEF_INDEX.get(m[1].replace(/[\s-]+/g, " ")) || undefined;
    }
    // 2. "Recette du chef Jean Dupont" dans le titre
    for (const text of [h1, node && node.name, meta.title]) {
      const m = CHEF_IN_TITLE.exec(normSpace(text));
      if (m) return m[1];
    }
    // 3. Auteur qui se présente comme chef ("Chef Damien")
    const chefAuthor = authors.find((a) => /\bchef\b/i.test(a) && a.length <= 60);
    return chefAuthor ? chefAuthor.replace(/^\s*(?:le\s+)?chef\s+/i, "") : undefined;
  }

  // ── Métadonnées et texte principal (pour l'IA) ─────────────────
  function getPageMeta(doc, pageUrl) {
    const meta = (...sels) => {
      for (const s of sels) { const v = cleanInline(doc.querySelector(s)?.getAttribute("content")); if (v) return v; }
      return undefined;
    };
    return {
      title: meta('meta[property="og:title"]', 'meta[name="twitter:title"]') || cleanInline(doc.title) || undefined,
      description: meta('meta[property="og:description"]', 'meta[name="description"]'),
      image: pickImageUrl(meta('meta[property="og:image"]', 'meta[name="twitter:image"]'), pageUrl),
      siteName: meta('meta[property="og:site_name"]') || new URL(pageUrl).hostname.replace(/^www\./, ""),
    };
  }

  const NOISE = [
    "script", "style", "noscript", "template", "iframe", "svg", "canvas", "video", "audio", "img", "picture",
    "nav", "header", "footer", "aside", "form", "button", "select",
    '[role="navigation"]', '[role="banner"]', '[role="contentinfo"]', '[aria-hidden="true"]',
    "#comments", ".comments", ".comment-list", "#respond",
    ".adsbygoogle", ".advertisement", ".advert", ".ads", ".ad", '[id^="ad-"]', '[class^="ad-"]', '[id*="google_ads"]',
    ".share", ".sharing", ".social", ".newsletter", ".related", ".related-posts", ".breadcrumb", ".sidebar",
    '[class*="breadcrumb" i]', '[id*="breadcrumb" i]', '[class*="ariane" i]', '[aria-label*="breadcrumb" i]', '[aria-label*="fil d" i]',
    '[itemtype*="BreadcrumbList"]', '[class*="newsletter" i]', '[id*="newsletter" i]',
    '[class*="cookie"]', '[class*="popup"]', '[class*="modal"]',
  ].join(",");

  /** ⚠️ Modifie le document : à appeler après la lecture du JSON-LD. */
  function extractMainText(doc) {
    doc.querySelectorAll(NOISE).forEach((el) => el.remove());
    let root = doc.body;
    let best = 0;
    doc.querySelectorAll('[class*="recipe" i], [id*="recipe" i], [class*="recette" i], [itemtype*="Recipe"]').forEach((el) => {
      const len = (el.textContent || "").length;
      if (len > best) { best = len; root = el; }
    });
    if (best < 400) {
      for (const sel of ["article", "main", '[role="main"]', ".entry-content", ".post-content"]) {
        const el = doc.querySelector(sel);
        if (el && (el.textContent || "").trim().length > 400) { root = el; break; }
      }
    }
    if (!root) return "";
    root.querySelectorAll("br").forEach((el) => el.replaceWith("\n"));
    root.querySelectorAll("li").forEach((el) => el.prepend("- "));
    root.querySelectorAll("p, li, h1, h2, h3, h4, h5, h6, div, tr, section, dt, dd").forEach((el) => el.append("\n"));
    const text = (root.textContent || "")
      .replace(/ | /g, " ")
      .split("\n").map((l) => l.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");
    return text.slice(0, CONFIG.MAX_AI_CHARS);
  }

  // ── Lecture sans IA des recettes "en texte libre" ──────────────
  /*
   * Pour les blogs sans données structurées. On repère :
   *  - les ingrédients : lignes/paragraphes/listes où la plupart des éléments commencent par
   *    une quantité ("225 g de biscuits, 65 g de beurre…"), avec leur rubrique ("La base :") ;
   *  - les étapes : liste numérotée de phrases, sinon paragraphes numérotés "1. …",
   *    sinon paragraphes sous un titre "Préparation" ;
   *  - portions et temps : "Pour 6 à 8 personnes", "préparation 30 min", "cuisson 1h30".
   */
  const normSpace = (s) => String(s || "").replace(/ | /g, " ").replace(/\s+/g, " ").trim();
  const hasQty = (s) => parseIngredient(s).quantity != null;
  const IMPERATIVE = /\b(?!(?:assez|chez)\b)[a-zàâçéèêëîïôûùüÿœ]{3,}ez\b/i; // "Préchauffez", "mélangez"…
  const NOT_INGREDIENT_LABEL = /ustensile|mat[ée]riel|astuce|conseil|note|remarque|variante|conservation|pour \d|personne|portion|temps|pr[ée]paration|cuisson|repos/i;
  const STEP_HEADING = /pr[ée]paration|[ée]tapes?|instructions|r[ée]alisation|d[ée]roul[ée]|m[ée]thode|la recette|progression|marche [àa] suivre/i;
  const ING_HEADING = /ingr[ée]dients?/i;

  /** Découpe "225 g de biscuits (moitié A, moitié B), 65 g de beurre, 1,5 kg…" aux virgules de premier niveau. */
  function splitItems(text) {
    const parts = [];
    let depth = 0, cur = "";
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (c === "(" || c === "[") depth++;
      else if ((c === ")" || c === "]") && depth > 0) depth--;
      const decimal = c === "," && /\d/.test(text[i - 1] || "") && /\d/.test(text[i + 1] || "");
      if ((c === "," || c === ";") && depth === 0 && !decimal) { parts.push(cur); cur = ""; continue; }
      cur += c;
    }
    parts.push(cur);
    return parts
      .flatMap((p) => p.split(/\s\+\s(?=\d)/)) // "300 g de X + 100 g de Y"
      .map((s) => s.trim().replace(/^(?:et|and)\s+/i, "").replace(/[.;:]+$/, "").trim())
      .filter(Boolean);
  }

  /** Lignes d'un bloc, en respectant les <br>. */
  function blockLines(el) {
    const c = el.cloneNode(true);
    c.querySelectorAll("br").forEach((b) => b.replaceWith("\n"));
    return (c.textContent || "").split("\n").map(normSpace).filter(Boolean);
  }

  /** Classe une ligne : "ing" (ingrédients sûrs), "maybe" (courte, sans quantité : "sel, poivre"), "label" (titre seul), "other". */
  function classifyLine(line, fromList) {
    let label = null;
    let body = line;
    const m = /^([^:]{2,50}?)\s*:\s*(.*)$/.exec(line);
    if (m && !m[1].includes(",") && !/https?$/i.test(m[1])) { label = normSpace(m[1]); body = m[2]; }
    if (label && !body) return { kind: "label", label };
    if (label && NOT_INGREDIENT_LABEL.test(label)) return { kind: "other", label };

    const items = fromList ? [body] : splitItems(body);
    if (!items.length) return { kind: "other" };
    const withQty = items.filter(hasQty).length;
    const short = items.every((s) => s.length <= 110);
    const prose = /[.!?]\s+[A-ZÀ-Ý]/.test(body) || items.some((s) => IMPERATIVE.test(s));

    if (short && !prose) {
      if (items.length >= 2 && withQty >= 2 && withQty / items.length >= 0.5) return { kind: "ing", label, items };
      if (items.length === 1 && withQty === 1 && body.length <= 90) return { kind: "ing", label, items };
      if (body.length <= 70 && withQty === 0) return { kind: "maybe", label, items };
    }
    return { kind: "other", label, text: line };
  }

  function linkRatio(el) {
    const total = (el.textContent || "").trim().length || 1;
    let linked = 0;
    el.querySelectorAll("a").forEach((a) => { linked += (a.textContent || "").trim().length; });
    return linked / total;
  }

  // Fin de l'article : tout ce qui suit n'est plus la recette (suggestions, offres d'emploi, newsletter…)
  const PAGE_END = /^(?:[àa] voir aussi|[àa] lire aussi|lire aussi|voir aussi|articles? (?:les plus lus|similaires|li[ée]s)|les plus lus|derni[èe]res? (?:offres|actualit|articles|recettes)|offres? d'emploi|newsletter|vid[ée]os?(?:\s*[-–]\s*podcasts?)?|podcasts?|s[ée]lection de la r[ée]daction|commentaires?|vos commentaires|laisser un commentaire|ajouter un commentaire|poser une question|sur le m[êe]me th[èe]me|vous aimerez aussi|recettes similaires|nos autres recettes|partager (?:cet|la) (?:article|recette)|un seul clic pour acc[ée]der)\b/i;

  function extractHeuristic(doc, sourceUrl, meta) {
    const d = doc.cloneNode(true);
    d.querySelectorAll(NOISE + ',[class*="comment" i],[id*="comment" i],[class*="menu" i],[class*="navigation" i],[class*="paywall" i],[class*="offre" i],[class*="emploi" i],[class*="job" i]').forEach((el) => el.remove());
    let root = d.body;
    if (!root) return null;
    // Recette encadrée par un intertitre « Ingrédients » puis « Préparation » : on lit seulement le bloc qui contient
    // les deux (le corps de l'article), pas les encadrés du site autour (« Sur le vif », compteurs Pinterest…).
    try {
      const isHead = (el, re) => { const t = normSpace(el.textContent); return t.length > 0 && t.length <= 60 && re.test(t) && !hasQty(t); };
      const heads = [...root.querySelectorAll("h2, h3, h4, h5, h6, p, strong, b")];
      const ingH = heads.find((el) => isHead(el, ING_HEADING));
      const stepH = ingH && heads.find((el) => (ingH.compareDocumentPosition(el) & Node.DOCUMENT_POSITION_FOLLOWING) && !ingH.contains(el)
        && isHead(el, STEP_HEADING) && !ING_HEADING.test(el.textContent));
      if (stepH) {
        let box = ingH.parentElement;
        while (box && !box.contains(stepH)) box = box.parentElement;
        if (box && box !== root && normSpace(box.textContent).length >= 200) root = box;
      }
    } catch { /* lecture de toute la page */ }

    // 1. Parcours des blocs dans l'ordre du document
    const BLOCKS = "h1, h2, h3, h4, h5, h6, p, ul, ol, div";
    const entries = []; // { kind, label, items, text, section, el }
    let section = null;
    let afterStepHeading = false;
    for (const el of root.querySelectorAll(BLOCKS)) {
      const tag = el.tagName;
      if (tag !== "DIV" && PAGE_END.test(normSpace(el.textContent).slice(0, 60)) && entries.some((e) => e.kind === "ing" || e.kind === "list")) break; // fin de l'article
      if (tag !== "UL" && tag !== "OL" && el.closest("li")) continue; // contenu d'un élément de liste : traité avec la liste
      if (/^H[1-6]$/.test(tag)) {
        const t = normSpace(el.textContent);
        const isTitle = tag === "H1" || (meta.title && meta.title.toLowerCase().includes(t.toLowerCase()));
        // le titre de la page (« La recette de pot-au-feu de… ») n'annonce pas les étapes
        afterStepHeading = !isTitle && STEP_HEADING.test(t) && !ING_HEADING.test(t);
        section = !afterStepHeading && !ING_HEADING.test(t) && !isTitle && t.length <= 50 ? t.replace(/\s*:$/, "") : null;
        entries.push({ kind: "heading", text: t, step: afterStepHeading });
        continue;
      }
      if (tag === "DIV" && el.querySelector("p, div, ul, ol, table, h1, h2, h3, h4, h5, h6")) continue; // conteneur
      if (tag === "UL" || tag === "OL") {
        if (el.parentElement && el.parentElement.closest("ul, ol")) continue; // sous-liste
        const lis = [...el.children].filter((c) => c.tagName === "LI");
        if (!lis.length) continue;
        const texts = lis.map((li) => normSpace(li.textContent)).filter(Boolean);
        const linkedItems = lis.filter((li) => linkRatio(li) > 0.5).length; // fil d'Ariane, « à lire aussi »…
        // liste surtout faite de liens : gardée seulement sous « Ingrédients » (blogs qui lient chaque produit)
        entries.push({ kind: "list", ordered: tag === "OL", texts, section, step: afterStepHeading, links: linkedItems / lis.length, linky: linkRatio(el) > 0.6 });
        continue;
      }
      // Intertitre sans deux-points : paragraphe court entièrement en gras, ou "Ingrédients pour 4 personnes", "Préparation"…
      const lines = blockLines(el);
      const boldText = normSpace([...el.querySelectorAll("strong, b")].map((s) => s.textContent).join(" "));
      const whole = normSpace(el.textContent);
      const looksLikeTitle =
        lines.length === 1 && whole.length <= 60 && !hasQty(whole) &&
        ((boldText && boldText.length >= whole.length - 2 && !/[.!?]$/.test(whole)) ||
          /^(?:les?\s+)?(?:ingr[ée]dients?|pr[ée]paration|[ée]tapes?|instructions|r[ée]alisation|progression|pour (?:la|le|les|l['’]) |pour (?:servir|d[ée]corer|accompagner|garnir|finir|le service|la finition)\s*:?$)/i.test(whole));
      if (looksLikeTitle) {
        const t = whole.replace(/\s*:$/, "");
        const isStep = STEP_HEADING.test(t) && !ING_HEADING.test(t) && !/^pour /i.test(t);
        afterStepHeading = isStep;
        section = !isStep && !ING_HEADING.test(t) && !NOT_INGREDIENT_LABEL.test(t) && !(meta.title && meta.title.toLowerCase().includes(t.toLowerCase())) ? t : null;
        entries.push({ kind: "heading", text: t, step: isStep });
        continue;
      }
      if (linkRatio(el) > 0.5) continue; // bloc de liens (« à lire aussi », thèmes…)
      // Paragraphe qui commence par un intertitre en gras (« Silure » ↵ 480 g de filet…, « Dressage » ↵ Disposer…)
      const lead = el.firstElementChild;
      if (lines.length > 1 && lead && /^(?:STRONG|B)$/.test(lead.tagName) && normSpace(lead.textContent) === lines[0]
        && lines[0].length <= 60 && !hasQty(lines[0]) && !normSpace(el.textContent).startsWith(" ")) {
        const t = lines.shift().replace(/\s*:$/, "");
        if (STEP_HEADING.test(t) && !ING_HEADING.test(t) && !/^pour /i.test(t)) { afterStepHeading = true; section = null; }
        else if (ING_HEADING.test(t)) { afterStepHeading = false; section = null; }
        else section = t; // sous-partie (ingrédients ou étapes), sans changer de rubrique
        entries.push({ kind: "heading", text: t, step: afterStepHeading });
      }
      const emText = normSpace([...el.querySelectorAll("em, i")].map((x) => x.textContent).join(" "));
      const italic = !!emText && emText.length >= whole.length * 0.8; // crédit du livre, légende…
      for (const line of lines) {
        const c = classifyLine(line, false);
        c.italic = italic;
        if (c.kind === "label") {
          const isStepLabel = STEP_HEADING.test(c.label) && !ING_HEADING.test(c.label);
          afterStepHeading = isStepLabel;
          section = !isStepLabel && !ING_HEADING.test(c.label) && !NOT_INGREDIENT_LABEL.test(c.label) ? c.label : null;
          entries.push({ kind: "heading", text: c.label, step: isStepLabel });
          continue;
        }
        entries.push({ ...c, section: c.label || section, text: line, step: afterStepHeading });
      }
    }

    // 2. Ingrédients : lignes sûres + lignes courtes sans quantité qui les suivent ("sel, poivre")
    const ingredients = [];
    let prevWasIng = false, inIng = false; // inIng : sous un intertitre « Ingrédients », avant « Préparation »
    for (const e of entries) {
      if (e.kind === "heading") { if (e.step) inIng = false; else if (ING_HEADING.test(e.text)) inIng = true; }
      if (e.kind === "list" && !e.step) {
        if (e.linky && !inIng) { prevWasIng = false; continue; }
        const cls = e.texts.map((t) => classifyLine(t, true));
        const ing = cls.filter((c) => c.kind === "ing").length;
        // sous « Ingrédients », une ligne bavarde (« Si vous n'en avez pas, n'en mettez pas ») ne fait pas rejeter la liste
        const ok = inIng ? e.texts.length >= 1 && ing / e.texts.length >= 0.5
          : e.texts.length >= 2 && ing / e.texts.length >= 0.5 && cls.every((c) => c.kind === "ing" || c.kind === "maybe");
        if (ok) {
          e.texts.forEach((t) => ingredients.push({ ...parseIngredient(t), section: e.section || undefined }));
          prevWasIng = true;
        } else prevWasIng = false;
        continue;
      }
      if (!e.step && (e.kind === "ing" || (e.kind === "maybe" && prevWasIng))) {
        e.items.forEach((t) => ingredients.push({ ...parseIngredient(t), section: e.section || undefined }));
        prevWasIng = true;
      } else if (e.kind !== "heading" || e.step) {
        prevWasIng = false;
      }
    }

    // 3. Étapes : listes numérotées de phrases…
    let steps = [];
    const firstIng = entries.findIndex((e) => e.kind === "ing" || (e.kind === "list" && !e.step && e.texts.filter((t) => classifyLine(t, true).kind === "ing").length >= 2));
    for (const [idx, e] of entries.entries()) {
      if (e.kind !== "list" || (!e.ordered && !e.step)) continue;
      if (e.links > 0.5 || e.linky) continue;                      // liste de liens (fil d'Ariane…)
      if (!e.step && firstIng >= 0 && idx < firstIng) continue;    // liste numérotée AVANT les ingrédients : pas la préparation
      const avg = e.texts.reduce((n, t) => n + t.length, 0) / e.texts.length;
      const qtyRatio = e.texts.filter((t) => classifyLine(t, true).kind === "ing").length / e.texts.length;
      if (e.texts.length >= 2 && avg >= 25 && qtyRatio < 0.5) {
        e.texts.forEach((t) => steps.push({ text: t.replace(STEP_NUMBERING, "").trim() }));
        e.isSteps = true;
      }
    }
    // Petites recettes annexes après les étapes ("Le coulis : 300 g de…" puis "Mixez le tout…")
    const lastStepList = entries.map((e) => !!e.isSteps).lastIndexOf(true);
    if (lastStepList >= 0) {
      let annexSection = null;
      for (const e of entries.slice(lastStepList + 1)) {
        if (e.kind === "ing") annexSection = e.section || null;
        else if (e.kind === "other" && annexSection && e.text && e.text.length >= 15 && IMPERATIVE.test(e.text)) {
          steps.push({ text: e.text.replace(STEP_NUMBERING, "").trim(), section: annexSection });
        } else if (e.kind === "heading" || e.kind === "list") annexSection = null;
      }
    }
    // … sinon paragraphes numérotés "1. …", "Étape 2 : …"
    if (steps.length < 2) {
      // toute ligne qui commence par un numéro d'étape, même courte (« ÉTAPE 5 : Au moment de servir, ajouter… »)
      const numbered = entries.filter((e) => e.kind !== "heading" && e.kind !== "list" && e.text && /^(?:[ée]tape\s*)?\d{1,2}\s*[.):–-]\s*\S/i.test(e.text));
      if (numbered.length >= 2) steps = numbered.map((e) => ({ text: e.text.replace(STEP_NUMBERING, "").trim() }));
    }
    // Listes prises hors de toute rubrique « Préparation » alors que des paragraphes y sont rangés : les paragraphes l'emportent
    const listOutsideSteps = entries.some((e) => e.isSteps && !e.step);
    const paraUnderHeading = entries.filter((e) => e.step && e.kind !== "heading" && e.kind !== "list" && e.text && e.text.length >= 20).length;
    if (listOutsideSteps && paraUnderHeading >= 2) steps = [];
    // … sinon paragraphes sous un titre "Préparation"
    if (steps.length < 2) {
      // On s'arrête au premier texte qui n'est plus la recette (crédit du livre en italique, « Découvrez aussi », signature…)
      const END = /^(?:d[ée]couvre[zr]?|[àa] lire|lire aussi|voir aussi|retrouve[zr]?|[ée]crit par|publi[ée]e? par|par la r[ée]daction|cr[ée]dits?|photos?\s*:|©|source\s*:|recette (?:extraite|issue|tir[ée]e)|extrait d)/i;
      steps = [];
      for (const e of entries) {
        if (!e.step || e.kind === "heading" || e.kind === "list" || !e.text || e.text.length < 20) continue;
        if (END.test(e.text) || e.italic || /\d\s*€|€\s*\d|[ée]d(?:\.|itions?)\s+[A-Z]/.test(e.text)) { if (steps.length >= 2) break; continue; }
        steps.push({ text: e.text.replace(STEP_NUMBERING, "").trim(), section: e.section || undefined });
      }
    }

    if (ingredients.length < 2 || steps.length < 2) return null;

    // 4. Portions et temps, dans le texte de la page
    const text = normSpace(root.textContent);
    const serv = /pour\s+(\d{1,2})(?:\s*(?:à|-|–)\s*\d{1,2})?\s*(?:personnes?|pers\b|parts?|portions?|gourmands?|convives?)/i.exec(text);
    const timeAfter = (word) => {
      const m = new RegExp(`${word}\\s*:?\\s*((?:\\d+\\s*(?:h|heures?|min(?:utes?)?|mn)\\s*)+)`, "i").exec(text);
      return m ? parseDuration(m[1]) : null;
    };
    const prepTimeMin = timeAfter("pr[ée]paration");
    const cookTimeMin = timeAfter("cuisson");

    // Titre : le <h1> de la page, sinon le titre de l'onglet sans le nom du site ("… - Lady Coquillette")
    const h1 = normSpace(doc.querySelector("h1")?.textContent);
    const tabTitle = (meta.title || "").split(/\s+[-|–—·»]\s+/)[0];
    return {
      title: (h1 && h1.length <= 120 ? h1 : tabTitle) || "Recette sans titre",
      description: meta.description ? meta.description.slice(0, 300) : undefined,
      image: meta.image,
      sourceUrl, siteName: meta.siteName,
      servings: serv ? Number(serv[1]) : null,
      yieldText: serv ? normSpace(serv[0]).replace(/^(?:proportions?|quantit[ée]s?)\s+/i, "").replace(/^pour\s+/i, "").toLowerCase() : undefined,
      prepTimeMin, cookTimeMin,
      totalTimeMin: totalOf(prepTimeMin, cookTimeMin, null),
      ingredients,
      steps: steps.filter((s, i, arr) => s.text && (i === 0 || s.text !== arr[i - 1].text)),
      extractedVia: "html",
      extractedAt: new Date().toISOString(),
    };
  }


  // ── Photo d'une recette : lecture du texte SUR LE TÉLÉPHONE (Tesseract.js), puis découpage sans IA ──
  /*
   * Tesseract est intégré à l'appli (dossier ocr/ : module, moteur et français) : rien n'est téléchargé ailleurs,
   * ça marche hors ligne, et aucune photo n'est envoyée nulle part.
   */
  const OCR_BASE = new URL("ocr/", location.href).href;
  const TESSERACT_URL = OCR_BASE + "tesseract.min.js";
  const OCR_OPTIONS = {
    workerPath: OCR_BASE + "worker.min.js",
    corePath: OCR_BASE + "core",
    langPath: OCR_BASE + "lang",
    workerBlobURL: false, // le module est servi par l'appli elle-même (aussi dans les apps iPhone et Android)
  };
  let tesseractLoading = null;
  function loadTesseract() {
    if (window.Tesseract) return Promise.resolve(window.Tesseract);
    if (!tesseractLoading) {
      tesseractLoading = new Promise((resolve, reject) => {
        const s = document.createElement("script");
        s.src = TESSERACT_URL; s.async = true;
        s.onload = () => (window.Tesseract ? resolve(window.Tesseract) : reject(new Error("module absent")));
        s.onerror = () => reject(new Error("chargement impossible"));
        document.head.append(s);
      }).catch((err) => {
        tesseractLoading = null;
        throw new ExtractError("OCR_UNAVAILABLE", `Impossible de charger le module de lecture des photos (${err.message}).`);
      });
    }
    return tesseractLoading;
  }

  /** Photo → image redressée, en niveaux de gris, contrastée, ~2000 px : ce que l'OCR lit le mieux. */
  /** Photo → image ~2000 px, tournée de `rot` degrés, prête pour l'OCR : noir et blanc adaptatif (page jaunie,
   *  verso qui transparaît, ombre) ou simple contraste renforcé. */
  const loadImage = (file) => new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new ExtractError("BAD_IMAGE", "Cette image n'a pas pu être ouverte.")); };
    img.src = url;
  });
  function prepareImage(img, rot = 0, mode = "adapt", big = false) {
    const w0 = img.naturalWidth, h0 = img.naturalHeight;
    // petites photos (capture, image reçue par message) : agrandies davantage, le texte y est souvent fin
    const scale = big && Math.max(w0, h0) < 1300 ? Math.min(3, 3000 / Math.max(w0, h0)) : Math.min(2, 2000 / Math.max(w0, h0));
    const W = Math.round(w0 * scale), H = Math.round(h0 * scale);
    const turn = rot % 180 !== 0;
    const canvas = document.createElement("canvas");
    canvas.width = turn ? H : W; canvas.height = turn ? W : H;
    const w = canvas.width, h = canvas.height;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (rot === 90) { ctx.translate(w, 0); ctx.rotate(Math.PI / 2); }          // quart de tour, sans décalage (pas de flou)
    else if (rot === 270) { ctx.translate(0, h); ctx.rotate(-Math.PI / 2); }
    else if (rot === 180) { ctx.translate(w, h); ctx.rotate(Math.PI); }
    ctx.drawImage(img, 0, 0, W, H);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    try {
      const data = ctx.getImageData(0, 0, w, h);
      const px = data.data, n = w * h, gray = new Float32Array(n);
      for (let i = 0; i < n; i++) gray[i] = (px[i * 4] * 299 + px[i * 4 + 1] * 587 + px[i * 4 + 2] * 114) / 1000 | 0;
      if (mode === "adapt") {
        // seuil local : chaque point est comparé à la moyenne de son voisinage (image intégrale)
        const I = new Float64Array((w + 1) * (h + 1));
        for (let y = 0; y < h; y++) {
          let row = 0;
          for (let x = 0; x < w; x++) { row += gray[y * w + x]; I[(y + 1) * (w + 1) + x + 1] = I[y * (w + 1) + x + 1] + row; }
        }
        const r = Math.max(8, Math.round(Math.max(w, h) / 60));
        for (let y = 0; y < h; y++) {
          const y0 = Math.max(0, y - r), y1 = Math.min(h, y + r + 1);
          for (let x = 0; x < w; x++) {
            const x0 = Math.max(0, x - r), x1 = Math.min(w, x + r + 1);
            const sum = I[y1 * (w + 1) + x1] - I[y0 * (w + 1) + x1] - I[y1 * (w + 1) + x0] + I[y0 * (w + 1) + x0];
            const v = gray[y * w + x] < (sum / ((x1 - x0) * (y1 - y0))) * 0.85 ? 0 : 255;
            px[(y * w + x) * 4] = px[(y * w + x) * 4 + 1] = px[(y * w + x) * 4 + 2] = v;
          }
        }
      } else {
        const hist = new Uint32Array(256);
        for (let i = 0; i < n; i++) hist[gray[i] | 0]++;
        let lo = 0, hi = 255, acc = 0;
        for (; lo < 255 && (acc += hist[lo]) < n * 0.02; lo++);
        acc = 0;
        for (; hi > 0 && (acc += hist[hi]) < n * 0.02; hi--);
        const span = Math.max(1, hi - lo);
        for (let i = 0; i < n; i++) {
          const v = Math.max(0, Math.min(255, ((gray[i] - lo) * 255) / span));
          px[i * 4] = px[i * 4 + 1] = px[i * 4 + 2] = v;
        }
      }
      ctx.putImageData(data, 0, 0);
    } catch { /* image protégée : on garde la couleur */ }
    return canvas;
  }

  /*
   * Lignes lues par Tesseract → lignes propres : on retire les mots hors de la colonne de texte (annotations dans
   * la marge, bord de la page voisine) et, en bout de ligne, les mots peu sûrs ou les signes isolés.
   */
  function cleanOcrPage(data, width) {
    // traits de la mise en page collés aux mots (« _PROPORTIONS », « poivre._ ») : retirés
    const tidy = (t) => String(t || "").replace(/^[_~—–]+|[_~—–]+$/g, "");
    const blocks = (data.blocks || []).filter((b) => b && b.bbox); // ordre de lecture de Tesseract (colonnes comprises)
    const allLines = blocks.flatMap((bl) => (bl.paragraphs || []).flatMap((p) => p.lines || []));
    const words = allLines.flatMap((l) => l.words || []);
    const good = words.filter((w) => w.confidence >= 85 && tidy(w.text).replace(/[^a-zà-ÿ0-9]/gi, "").length >= 3);
    if (good.length < 8) {
      return (data.lines || []).map((l) => ({ text: normSpace(l.text || ""), h: l.bbox ? l.bbox.y1 - l.bbox.y0 : 0 })).filter((l) => l.text);
    }
    const pct = (arr, p) => { const v = [...arr].sort((x, y) => x - y); return v[Math.min(v.length - 1, Math.max(0, Math.round((v.length - 1) * p)))]; };
    const tol = width * 0.02;
    const left = pct(good.map((w) => w.bbox.x0), 0.03) - tol;   // zone de texte : là où sont les mots sûrs
    const right = pct(good.map((w) => w.bbox.x1), 0.97) + tol;
    const outside = (w) => { const c = (w.bbox.x0 + w.bbox.x1) / 2; return c < left || c > right; };
    const letters = (t) => (t.match(/[a-zà-ÿ0-9]/gi) || []).length;
    const odd = (t) => /[^a-zà-ÿ0-9\s,.'’()%/°:;!?«»"½¼¾-]/i.test(t);   // { } > < @ # | = $ € * &…
    const numeric = (t) => /^\d+(?:[.,]\d+)?[,.]?$/.test(t);
    const junk = (w) => {
      const t = tidy(w.text), c = w.confidence;
      if (!t) return true;
      if (outside(w)) return c < 60 || (letters(t) <= 3 && c < 95);         // annotation dans la marge
      if (!letters(t)) return c < 90;                                       // signe isolé (|, #, =…)
      if (odd(t)) return c < 85;                                            // fragment avec des signes bizarres
      if (numeric(t)) return c < 40;
      if (c < 45) return letters(t) <= 3 || (c < 25 && letters(t) < 5);    // mot très peu sûr
      return c < 70 && (letters(t) <= 2 || letters(t) / t.length < 0.6);   // fragment douteux
    };
    const cleanLine = (l) => {
      let ws = (l.words || []).filter((w) => tidy(w.text));
      while (ws.length && junk(ws[0])) ws.shift();
      while (ws.length && junk(ws[ws.length - 1])) ws.pop();
      ws = ws.filter((w) => !outside(w) || w.confidence >= 60 && letters(tidy(w.text)) > 3); // annotation collée au texte
      if (!ws.length) return null;
      const avg = ws.reduce((x, w) => x + w.confidence, 0) / ws.length;
      const text = normSpace(ws.map((w) => tidy(w.text)).join(" "));
      if (avg < 50 || !/[a-zà-ÿ0-9]{2}/i.test(text)) return null;
      return { text, h: Math.max(...ws.map((w) => w.bbox.y1)) - Math.min(...ws.map((w) => w.bbox.y0)) };
    };
    const out = [];
    const blank = () => { if (out.length && !out[out.length - 1].blank) out.push({ blank: true, text: "", h: 0 }); };
    for (const bl of blocks) {
      const paras = (bl.paragraphs || []).map((p) => (p.lines || []).map(cleanLine).filter(Boolean)).filter((p) => p.length);
      const lines = paras.flat();
      if (!lines.length) continue;
      // colonne étroite de libellés (« Ingrédients / principaux », « Ustensiles / de préparation ») : un seul titre de rubrique
      const narrow = bl.bbox && bl.bbox.x1 - bl.bbox.x0 < (right - left) * 0.25;
      const labelText = lines.map((l) => l.text).join(" ");
      // colonne de libellés lue d'un bloc (« Ingrédients principaux Crème d'accompagnement Ustensiles… ») : on l'écarte
      const LABELS = /ingr[ée]d|ustensil|mat[ée]riel|accompagn|garniture|pr[ée]sentation|d[ée]cor/gi;
      if (lines.length >= 4 && lines.every((l) => l.text.length <= 24 && !/\d/.test(l.text)) && (labelText.match(LABELS) || []).length >= 2) continue;
      if (narrow && lines.length <= 5 && lines.every((l) => l.text.length <= 24 && !/\d/.test(l.text))
        && (lines.length >= 2 || /ingr[ée]d|ustensil|mat[ée]riel|accompagn|garniture|d[ée]cor|sauce|p[âa]te|farce|cr[èe]me|gla[çc]age|sirop|marinade/i.test(labelText))) {
        // libellé de marge (« Ingrédients principaux ») : sa place dans le texte lu n'est pas fiable, on l'écarte
        continue;
      }
      for (const p of paras) {
        // mot isolé dans son paragraphe (bout de ligne coupé au bord de la photo) : sauf s'il annonce une rubrique
        if (p.length === 1 && !/\s/.test(p[0].text) && !/\d/.test(p[0].text)
          && !/^(?:ingr[ée]dients?|pr[ée]paration|[ée]tapes?|mat[ée]riel|ustensiles?|garniture|sauce|astuces?|conseils?|d[ée]coration|finition|r[ée]alisation)\b/i.test(p[0].text)) continue;
        blank(); out.push(...p);
      }
    }
    while (out.length && out[out.length - 1].blank) out.pop();
    return out;
  }

  // ── Lecture du texte par le téléphone (apps) : Vision sur iPhone, ML Kit sur Android. Bien meilleure que Tesseract ;
  //    elle prépare le texte pour l'IA du téléphone. Rien ne quitte l'appareil.
  const canPhoneRead = () => !!(APP && APP.photoText && window.webkit?.messageHandlers?.letuscook);
  const photoWaiting = new Map();
  window.LUC_photoText = (id, res) => { const w = photoWaiting.get(id); if (w) { photoWaiting.delete(id); w(res); } };
  /** Photo (JPEG base64) → lignes { text, x0, y0, x1, y1 } en points de l'image. */
  function phoneReadLines(image) {
    const id = Math.random().toString(36).slice(2);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { photoWaiting.delete(id); reject(new Error("délai dépassé")); }, 30000);
      photoWaiting.set(id, (res) => {
        clearTimeout(timer);
        if (res && res.ok && Array.isArray(res.lines)) resolve(res.lines.map((l) => ({ ...l, text: normSpace(l.text) })).filter((l) => l.text && l.x1 > l.x0 && l.y1 > l.y0));
        else reject(new Error((res && res.message) || "lecture impossible"));
      });
      window.webkit.messageHandlers.letuscook.postMessage({ type: "read-photo", id, image });
    });
  }
  /** Lignes dispersées sur la page → ordre de lecture : titre, puis colonne par colonne. null = saut de paragraphe. */
  function readingOrder(lines) {
    const mid = (a) => { const v = [...a].sort((x, y) => x - y); return v[v.length >> 1] || 0; };
    const H = mid(lines.map((l) => l.y1 - l.y0)) || 1;
    const yc = (l) => (l.y0 + l.y1) / 2;
    /** Bande blanche verticale qui sépare deux colonnes. */
    const columns = (L) => {
      if (L.length < 4) return null;
      const s = [...L].sort((a, b) => a.x0 - b.x0);
      let end = s[0].x1, best = null;
      for (let i = 1; i < s.length; i++) {
        const gap = s[i].x0 - end;
        if (gap > H * 0.7 && i >= 2 && s.length - i >= 2 && (!best || gap > best.gap)) best = { gap, i };
        end = Math.max(end, s[i].x1);
      }
      if (!best) return null;
      const a = s.slice(0, best.i), b = s.slice(best.i);
      // colonnes côte à côte, et non un tableau (« Farine …… 200 g ») dont les lignes se lisent d'un trait
      const span = (g) => [Math.min(...g.map((l) => l.y0)), Math.max(...g.map((l) => l.y1))];
      const [a0, a1] = span(a), [b0, b1] = span(b);
      if (Math.min(a1, b1) - Math.max(a0, b0) < H) return null;
      const small = a.length <= b.length ? a : b, other = small === a ? b : a;
      const paired = small.filter((l) => other.some((o) => Math.abs(yc(o) - yc(l)) < H * 0.45)).length;
      const short = Math.min(mid(a.map((l) => l.text.length)), mid(b.map((l) => l.text.length)));
      if (paired >= small.length * 0.7 && short <= 11) return "table";
      return [a, b];
    };
    /** Une seule colonne : de haut en bas, les morceaux d'une même ligne recollés. */
    const rows = (L) => {
      const out = [];
      for (const l of [...L].sort((a, b) => yc(a) - yc(b))) {
        const r = out[out.length - 1];
        if (r && Math.abs(yc(r) - yc(l)) < Math.min(r.y1 - r.y0, l.y1 - l.y0) * 0.45) r.parts.push(l); else out.push({ y0: l.y0, y1: l.y1, parts: [l] });
      }
      const res = [];
      out.forEach((r, i) => {
        if (i && r.y0 - out[i - 1].y1 > H * 0.95) res.push(null);
        res.push({ text: r.parts.sort((a, b) => a.x0 - b.x0).map((p) => p.text).join(" "), h: Math.max(...r.parts.map((p) => p.y1 - p.y0)) });
      });
      return res;
    };
    const order = (L) => {
      if (L.length < 5) return rows(L);
      const c = columns(L);
      if (c === "table") return rows(L);
      if (c) return [...order(c[0]), null, ...order(c[1])];
      // un titre, une introduction ou un pied de page en pleine largeur cache les colonnes : on en retire le moins possible
      const s = [...L].sort((a, b) => yc(a) - yc(b)), n = s.length;
      for (let out = 1; out <= n - 4; out++) for (let top = out; top >= 0; top--) {
        const m = s.slice(top, n - (out - top)), cut = columns(m);
        if (cut === "table") return rows(L);
        if (cut && m.length >= Math.max(4, n * 0.3)) return [...(top ? [...order(s.slice(0, top)), null] : []), ...order(cut[0]), null, ...order(cut[1]), ...(out - top ? [null, ...order(s.slice(n - (out - top)))] : [])];
      }
      return rows(L);
    };
    return lines.length ? order(lines) : [];
  }
  async function readPhotosByPhone(list, log) {
    const texts = [], lines = [];
    for (let i = 0; i < list.length; i++) {
      log(list.length > 1 ? `Lecture de la photo ${i + 1}/${list.length}…` : "Lecture de la photo…", "run");
      let found = await phoneReadLines(await photoToBase64(list[i], 2400, 0.9));
      // photo prise de travers : lignes plus hautes que larges → un quart de tour dans chaque sens
      const long = found.filter((l) => l.text.length > 6), chars = (L) => L.reduce((a, l) => a + l.text.length, 0);
      if (long.length && long.filter((l) => l.y1 - l.y0 > (l.x1 - l.x0) * 1.5).length > long.length * 0.4) {
        log("Photo tournée : redressement…", "run");
        let turned = null;
        for (const rot of [90, 270]) { const alt = await phoneReadLines(await photoToBase64(list[i], 2400, 0.9, rot)); if (!turned || chars(alt) > chars(turned)) turned = alt; }
        if (turned && chars(turned) >= chars(found) * 0.8) found = turned;
      }
      const ordered = readingOrder(found);
      texts.push(ordered.map((l) => (l ? l.text : "")).join("\n"));
      ordered.forEach((l) => l && lines.push({ text: l.text, h: l.h, photo: i }));
    }
    return { text: texts.join("\n\n"), lines };
  }

  /** Lit le texte d'une ou plusieurs photos (dans l'ordre). → { text, lines: [{ text, h, photo }] }
   *  `phone` : par la lecture du téléphone (pour son IA) ; Tesseract prend le relais si elle échoue ou ne lit presque rien. */
  async function readPhotos(files, onProgress = () => {}, { phone = false } = {}) {
    const t0 = performance.now();
    const log = (message, status = "info") => { try { onProgress(message, status, Math.round(performance.now() - t0)); } catch { /* */ } };
    const list = [...files].filter((f) => f && /^image\//.test(f.type || "image/"));
    if (!list.length) throw new ExtractError("BAD_IMAGE", "Choisissez une photo.");
    if (phone && canPhoneRead()) {
      try {
        const res = await readPhotosByPhone(list, log);
        const n = normSpace(res.text).length;
        if (n >= 40) { log(`Texte lu : ${n.toLocaleString("fr-FR")} caractères`, "ok"); return res; }
        log("Presque rien lu par le téléphone : nouvel essai avec Tesseract", "warn");
      } catch (err) {
        if (err.code === "BAD_IMAGE") throw err;
        log(`Lecture du téléphone indisponible (${err.message}) : Tesseract prend le relais`, "warn");
      }
    }
    log(window.Tesseract ? "Module de lecture prêt" : "Chargement du module de lecture (Tesseract)…", "run");
    const T = await loadTesseract();
    log("Préparation de la lecture en français…", "run");
    let worker;
    try {
      worker = await T.createWorker("fra", 1, OCR_OPTIONS);
      // découpage automatique de la page : colonnes, encadrés (par défaut, Tesseract lit tout comme un seul bloc)
      await worker.setParameters({ tessedit_pageseg_mode: "3", preserve_interword_spaces: "1" });
    } catch (err) {
      log("Module de lecture indisponible", "error");
      throw new ExtractError("OCR_UNAVAILABLE", `Le module de lecture (Tesseract) n'a pas pu démarrer (${err?.message || err}).`);
    }
    const texts = [], lines = [];
    try {
      for (let i = 0; i < list.length; i++) {
        log(list.length > 1 ? `Lecture de la photo ${i + 1}/${list.length} (10 à 20 s)…` : "Lecture de la photo (10 à 20 s)…", "run");
        const img = await loadImage(list[i]);
        const score = (d) => (d.words || []).filter((w) => w.confidence >= 80).length;
        const read = async (rot, mode, big) => {
          const canvas = prepareImage(img, rot, mode, big);
          const { data } = await worker.recognize(canvas);
          return { data, width: canvas.width, n: score(data) };
        };
        let best = await read(0, "stretch");
        // presque rien de sûr (page jaunie, verso qui transparaît) : on réessaie en noir et blanc adaptatif
        if (best.n < 80) { const alt = await read(0, "adapt", true); if (alt.n > best.n * 1.3) best = alt; }
        // photo prise de travers (lignes verticales) : on essaie un quart de tour dans chaque sens
        const vertical = (best.data.lines || []).filter((l) => l.bbox && l.text.trim().length > 6);
        if (vertical.length && vertical.filter((l) => l.bbox.y1 - l.bbox.y0 > (l.bbox.x1 - l.bbox.x0) * 1.5).length > vertical.length * 0.4) {
          log("Photo tournée : redressement…", "run");
          // lignes verticales : la photo redressée se lit dans l'ordre normal, on la préfère si elle est presque aussi lisible
          let turned = null;
          for (const rot of [90, 270]) { const alt = await read(rot, "stretch"); if (!turned || alt.n > turned.n) turned = alt; }
          if (turned && turned.n >= best.n * 0.8) best = turned;
        }
        const clean = cleanOcrPage(best.data, best.width);
        texts.push(clean.length ? clean.map((l) => l.text).join("\n") : best.data.text || "");
        clean.filter((l) => !l.blank).forEach((l) => lines.push({ text: l.text, h: l.h, photo: i }));
      }
    } finally {
      try { await worker.terminate(); } catch { /* */ }
    }
    const text = texts.join("\n\n");
    log(`Texte lu : ${normSpace(text).length.toLocaleString("fr-FR")} caractères`, "ok");
    return { text, lines };
  }

  /** Photo → JPEG ~1600 px en base64 (sans le préfixe data:), assez net pour l'IA et léger à envoyer. */
  function photoToBase64(file, maxSide = 1600, quality = 0.82, rot = 0) {
    return new Promise((resolve, reject) => {
      const url = URL.createObjectURL(file);
      const img = new Image();
      img.onload = () => {
        URL.revokeObjectURL(url);
        const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
        const c = document.createElement("canvas");
        const W = Math.round(img.naturalWidth * scale), H = Math.round(img.naturalHeight * scale), g = c.getContext("2d");
        c.width = rot ? H : W; c.height = rot ? W : H;
        if (rot === 90) { g.translate(H, 0); g.rotate(Math.PI / 2); } else if (rot === 270) { g.translate(0, W); g.rotate(-Math.PI / 2); }
        g.drawImage(img, 0, 0, W, H);
        const b64 = c.toDataURL("image/jpeg", quality).split(",")[1];
        c.width = c.height = 0; // libère tout de suite la mémoire (iPhone)
        resolve(b64);
      };
      img.onerror = () => { URL.revokeObjectURL(url); reject(new ExtractError("BAD_IMAGE", "Cette image n'a pas pu être ouverte.")); };
      img.src = url;
    });
  }

  /** Photo(s) → recette, lue par l'IA via le relais (Gemini). Meilleur résultat, y compris l'écriture manuscrite. */
  async function photosToRecipeAI(files, onProgress = () => {}) {
    const t0 = performance.now();
    const log = (message, status = "info") => { try { onProgress(message, status, Math.round(performance.now() - t0)); } catch { /* */ } };
    const list = [...files].filter(Boolean).slice(0, 6); // jusqu'à 6 pages
    if (!list.length) throw new ExtractError("BAD_IMAGE", "Choisissez une photo.");
    log("Préparation de la photo…", "run");
    const images = [];
    for (const f of list) images.push(await photoToBase64(f, 1400));
    const kb = Math.round(images.reduce((n, b) => n + b.length * 0.75, 0) / 1024);
    log(`Lecture par l'IA (${list.length > 1 ? `${list.length} photos, ` : ""}${kb} Ko envoyés, souvent 10 à 40 s)…`, "run");
    let res;
    // Un essai par appel au relais (< 1 min chacun). Texte de livre refusé → étapes résumées ;
    // trop lent ou saturé → modèle « lite », plus rapide. 4 essais au plus.
    // On commence par la combinaison qui a marché la dernière fois (au tout début : étapes résumées + modèle rapide,
    // le plus sûr pour une page de livre). Mémorisée après chaque réussite.
    let { mode, model } = (() => {
      try { const v = JSON.parse(localStorage.getItem("zbc.photoAI")); if (v && v.mode && v.model) return v; } catch { /* */ }
      return { mode: "compact", model: "lite" };
    })();
    for (let n = 1; n <= 4; n++) {
      log(`Essai ${n} : ${mode === "compact" ? "étapes résumées" : "lecture mot à mot"}, modèle ${model === "lite" ? "rapide" : "principal"}…`, "run");
      try {
        res = await callWorker("/photo", { images, mode, model });
        try { localStorage.setItem("zbc.photoAI", JSON.stringify({ mode, model })); } catch { /* */ }
        break;
      } catch (err) {
        if (err.code === "NOT_FOUND") err.message = "Le relais n'est pas à jour : mettez à jour le relais (dossier LetUsCook/relais) pour activer la lecture des photos par l'IA.";
        const slow = ["LLM_TIMEOUT", "LLM_BUSY", "RELAY_CUT"].includes(err.code);
        if (n < 4 && err.code === "RECITATION" && mode === "normal") { log("Gemini refuse de recopier un texte de livre", "warn"); mode = "compact"; continue; }
        if (n < 4 && slow) { log(err.code === "LLM_BUSY" ? "Gemini saturé" : "Gemini trop lent", "warn"); model = model === "lite" ? "main" : "lite"; continue; }
        if (n < 4 && err.code === "LLM_FAILED" && model === "lite") { log("Le modèle rapide n'a pas su lire la photo", "warn"); model = "main"; continue; }
        log(err.message, "error");
        throw err;
      }
    }
    const who = PROVIDER_NAMES[res.provider] || "l'IA";
    if (!res.recipe || res.recipe.found === false) {
      log(`${who} ne voit pas de recette sur la photo`, "error");
      throw new ExtractError("NO_RECIPE", "L'IA ne voit pas de recette sur cette photo. Cadrez la page entière, bien nette.");
    }
    const recipe = aiToRecipe(res.recipe, undefined, { siteName: "Photo" });
    recipe.extractedVia = "photo-llm";
    recipe.aiProvider = res.provider;
    log(`Recette lue par ${who} : ${recipe.ingredients.length} ingrédients, ${recipe.steps.length} étapes`, recipe.ingredients.length && recipe.steps.length ? "ok" : "warn");
    return recipe;
  }

  /*
   * Texte lu sur une photo → recette. L'OCR coupe les phrases en fin de ligne visuelle : on recolle les lignes,
   * on repère les rubriques (« Ingrédients », « Préparation », « Pour la pâte : »), puis les ingrédients
   * (lignes avec quantité) et les étapes (numérotées, ou paragraphes / phrases).
   */
  const OCR_BULLET = /^[\s•●▪■◦·*»>~=_|©®¢°o◆◇►▶✓✔-]{1,3}\s+(?=\S)/;
  const OCR_ING_HEAD = /^(?:les?\s+)?ingr[ée]dients?\b[^.]{0,40}$/i;
  const OCR_STEP_HEAD = /^(?:la\s+)?(?:pr[ée]paration|[ée]tapes?|instructions|r[ée]alisation|d[ée]roul[ée]|m[ée]thode|recette|progression|finition)(?:\s*:?\s*$|\s+(?:des?|du|de la|et)\s+[^\d:]{2,40}:?\s*$)/i;
  const OCR_STOP = /^(?:astuces?|conseils?|le conseil|bon [àa] savoir|variantes?|notes?|le petit plus|accord mets|vin conseill)/i;
  const OCR_STEP_START = /^(?:[ée]tape\s*)?\d{1,2}\s*[.,)/:–-]\s*(?=[A-ZÀ-Ýa-zà-ÿ])/i;
  const OCR_SECTION = /^(?:(?:pour|la|le|les|l['’])\s.{2,45}|[^\d,]{2,40}):\s*$/i;

  function recipeFromText(raw, opts = {}) {
    // 1. Lignes nettoyées (lignes vides = fin de paragraphe), mots coupés recollés
    const src = String(raw || "").normalize("NFC").replace(/\r/g, "").replace(/[‘’]/g, "'").replace(/[“”]/g, '"').replace(/ﬁ/g, "fi").replace(/ﬂ/g, "fl")
      // puces « ● » au fil du texte, souvent lues « e », « © », « o » : une nouvelle ligne à puce (« e Sortir le beurre »)
      .replace(/(^|\n|[.!:;]\s*|\s)[e©®•●▪◦·o&@]\s+(?=[A-ZÀ-Ý][a-zà-ÿ])/g, (m, before) => (/[.!:;]/.test(before) ? before.trimEnd() : before.trim() ? before : before) + "\n• ")
      .split("\n");
    const L = [];
    for (let i = 0; i < src.length; i++) {
      let line = src[i].replace(/\s+/g, " ").trim();
      if (!line) { L.push({ blank: true }); continue; }
      const bullet = OCR_BULLET.test(line);
      line = line.replace(OCR_BULLET, "").trim();
      // rubrique numérotée : « 1) Ingrédients », « 2) Préparation »
      line = line.replace(/^(?:\d{1,2}|[A-Za-z])\s*[).]\s+(?=(?:les?\s+|la\s+)?(?:ingr[ée]dients?|pr[ée]paration|[ée]tapes?|r[ée]alisation|instructions|recette)(?![a-zà-ÿ]))/i, "");
      if (!/[a-zà-ÿ0-9½¼¾]/i.test(line)) continue; // bruit (traits, points…)
      const prev = L[L.length - 1];
      if (prev && !prev.blank && /[a-zà-ÿ]-$/i.test(prev.text) && /^[a-zà-ÿ]/.test(line)) { prev.text = prev.text.slice(0, -1) + line; continue; }
      L.push({ text: line, bullet });
    }
    // Erreurs de lecture courantes des unités : « 1/21 » (1/2 l), « 10c| » (10 cl)
    for (const l of L) if (!l.blank) l.text = l.text.replace(/\b(\d\/\d)1\b(?=\s+d)/g, "$1 l").replace(/(\d)\s?c[|I]\b/g, "$1 cl");
    const lines = L.filter((l) => !l.blank);
    if (!lines.length) return null;
    const fullText = normSpace(lines.map((l) => l.text).join(" "));

    const isIngLine = (t) => hasQty(t) && t.length <= 90 && !(/[.!?]\s+[A-ZÀ-Ý]/.test(t)) && !IMPERATIVE.test(t.replace(/^\S+\s+\S+/, ""));
    const isTimeLine = (t) => /^\d+(?:\s*(?:à|-|–)\s*\d+)?\s*(?:personnes?|pers\.?|parts?|portions?)\b/i.test(t) || /^(?:temps\s+de\s+)?(?:pr[ée]paration|cuisson|repos|total)\s*:?\s*\d/i.test(t) || /^(?:march[ée]\s+)?pour\s+\d+(?:\s*(?:à|-|–)\s*\d+)?\s*(?:personnes?|pers|parts?|portions?)/i.test(t)
      || (t.length <= 80 && /\b(?:cuisson|repos|pr[ée]paration|attente|marinade)\s*:\s*\d/i.test(t))
      || /^(?:r[ée]alisation|difficult[ée]|niveau|co[uû]t|budget)\s*:\s*(?:tr[èe]s\s+)?(?:facile|simple|moyen\w*|difficile|[ée]lev[ée]|bon march[ée]|abordable|cher|\S+\s*\.?$)/i.test(t)
      || /^(?:proportions?|quantit[ée]s?)\s+pour\s+\d/i.test(t);
    const VERB_START = /^(?:faire|mettre|laisser|prendre|battre|cuire|fondre|remettre|r[ée]duire|[a-zàâçéèêëîïôûùüÿœ]{3,}(?:er|ir|ez))\b/i;
    const UTENSIL_LINE = /^\d+\s+(?:couteaux?|saladiers?|rouleaux?|assiettes?|sauci[èe]res?|moules?|casseroles?|po[êe]les?|plats?)\b/i;
    const isStepStartLoose = (t) => VERB_START.test(t) && t.split(" ").length >= 3 || IMPERATIVE.test(t.split(" ")[0]);
    const isStepStart = (t) => (VERB_START.test(t) && t.split(" ").length >= 3 || IMPERATIVE.test(t.split(" ")[0])) && !hasQty(t.split(",")[0]);
    // ligne d'ingrédient coupée en deux plutôt qu'un nouvel ingrédient tapé sur sa ligne (photo lue : toujours possible)
    const looksCut = (prev, t) => !!opts.lines || prev.length >= 34 || /[,(]$|\b(?:de|d'|du|des|et|ou|à|au|aux|en|pour|avec)$/i.test(prev) || /^[(]/.test(t)
      || /^(?:coup[ée]e?s?|hach[ée]e?s?|[ée]minc[ée]e?s?|r[âa]p[ée]e?s?|fondue?s?|ramolli|taill[ée]e?s?|pel[ée]e?s?|ciselée?s?|en\s)/i.test(t);
    const isSection = (t) => OCR_SECTION.test(t) && !hasQty(t) && !OCR_STEP_HEAD.test(t) && !OCR_ING_HEAD.test(t.replace(/:$/, ""));

    // 1 bis. Ingrédients rédigés en une phrase (« 1kg de petits pois…, 10cl d'huile…, poivre, Tabasco… ») : une ligne par ingrédient
    if (!L.some((l) => !l.blank && OCR_ING_HEAD.test(l.text))) {
      const qtyRe = /\b\d+(?:[.,/]\d+)?\s*(?:kg|g|mg|cl|dl|ml|l|c\.|cuill|pinc|sachet|pot|verre|tasse|tranche|gousse|botte|poign)/gi;
      for (let i = 0; i < L.length; i++) {
        if (L[i].blank) continue;
        let j = i; const parts = [];
        while (j < L.length && !L[j].blank) parts.push(L[j++].text);
        while (j < L.length - 1 && L[j].blank && !/\.\s*$/.test(parts[parts.length - 1]) && /,\s*\S*$/.test(parts.join(" ").slice(-40)) && L[j + 1] && !L[j + 1].blank && /^[a-zà-ÿ]/.test(L[j + 1].text)) {
          j++;
          while (j < L.length && !L[j].blank) parts.push(L[j++].text);
        }
        const para = parts.join(" ").replace(/-\s+(?=[a-zà-ÿ])/g, "");
        const head = para.split(/(?<=\.)\s+(?=\S)/)[0]; // la liste s'arrête au premier point
        const longLines = parts.length && parts.reduce((x, t) => x + t.length, 0) / parts.length >= 55 && parts.some((t) => t.length > 70);
        if (longLines && (head.match(/,/g) || []).length >= 3 && (head.match(qtyRe) || []).length >= 2 && !isStepStartLoose(head) && head.length > 60) {
          const items = []; let depth = 0, cur = "";
          for (const ch of head.replace(/\.$/, "")) {
            if (ch === "(") depth++; else if (ch === ")") depth = Math.max(0, depth - 1);
            if (ch === "," && depth === 0) { items.push(cur); cur = ""; } else cur += ch;
          }
          items.push(cur);
          const rest = para.slice(head.length).trim();
          const repl = [{ text: "Ingrédients" }, ...items.map((t) => ({ text: normSpace(t), bullet: true })).filter((x) => x.text), { blank: true }, { text: "Préparation" }];
          if (rest) repl.push({ text: rest.replace(/^\d{1,2}\s+(?=[A-ZÀ-Ý])/, "") });
          L.splice(i, j - i, ...repl);
          break;
        }
        if (isStepStartLoose(para)) break; // on est déjà dans les étapes
        i = j;
      }
    }

    // 2. Repères : rubrique ingrédients, rubrique étapes
    const idx = (re, from = 0) => L.findIndex((l, i) => i >= from && !l.blank && re.test(l.text.replace(/\s*:\s*$/, "")) && !/\d/.test(l.text.replace(/pour\s+\d+.*$/i, "")));
    const iIngHead = L.findIndex((l) => !l.blank && OCR_ING_HEAD.test(l.text));
    let iIng = iIngHead; // les ingrédients commencent juste après
    let iStep = idx(OCR_STEP_HEAD, iIng >= 0 ? iIng + 1 : 0);
    if (iIng < 0) {
      // pas de titre « Ingrédients » : premier groupe d'au moins 2 lignes avec quantité
      for (let i = 0; i < L.length - 1; i++) {
        if (L[i].blank || !isIngLine(L[i].text)) continue;
        const next = L.slice(i + 1).filter((l) => !l.blank).slice(0, 6); // une autre ligne avec quantité tout près
        if (next.some((l) => isIngLine(l.text)) && !UTENSIL_LINE.test(L[i].text)) { iIng = i - 1; break; }
      }
      // « RECETTE » en tête, avant la liste des ingrédients : les étapes sont plus bas
      if (iIng >= 0 && iStep >= 0 && iStep <= iIng) iStep = idx(OCR_STEP_HEAD, iIng + 1);
    }
    const noRefs = (t) => t.replace(/\b(?:p|pp|page)\.?\s*\d+/gi, "").replace(/\(voir[^)]*\)?/gi, ""); // « (voir recette p. 452) »
    const looksLikeStep = (t0) => { const t = noRefs(t0); return !hasQty(t) && (t.length > 45 || /[.!?]\s+\S/.test(t) || (/[.!]$/.test(t) && t.length > 25)); };

    // 3. Ingrédients
    const ingredients = [];
    let section;
    let endIng = iStep >= 0 ? iStep : L.length;
    if (iIng >= -1 && (iIng >= 0 || L.some((l) => !l.blank && isIngLine(l.text)))) {
      let last = null, skipping = false;
      for (let i = iIng + 1; i < endIng; i++) {
        const l = L[i];
        if (l.blank) { if (!(last && /\([^)]*$/.test(last.raw))) last = null; continue; }
        const t = l.text;
        if (OCR_STOP.test(t)) { endIng = i; break; }
        // « Matériel », « Ustensiles » : la liste qui suit n'est pas faite d'ingrédients
        if (/^(?:le\s+)?(?:mat[ée]riel|ustensiles?)\b/i.test(t)) { skipping = true; last = null; continue; }
        if (skipping) {
          if (!(isStepStart(t) || OCR_STEP_HEAD.test(t.replace(/\s*:\s*$/, "")) || OCR_ING_HEAD.test(t) || isSection(t) && !/ustensil|mat[ée]riel/i.test(t))) continue;
          skipping = false;
          if (isStepStart(t)) { endIng = i; break; } // le matériel est suivi des étapes
        }
        if (isTimeLine(t)) continue;
        // titre en capitales (« UNE TARTE AUX POMMES SANS COMPOTE ») : pas un ingrédient
        if (t === t.toUpperCase() && /[A-ZÀ-Ý]{3}.*\s.*[A-ZÀ-Ý]{3}/.test(t) && !/\d\s*(?:g|kg|cl|ml|l)\b/i.test(t)) { last = null; continue; }
        if (isSection(t)) { section = t.replace(/\s*:\s*$/, ""); last = null; continue; }
        // petit titre sans « : » au-dessus d'une liste (« Ragu », « Béchamel », « Pâtes ») : sous-partie des ingrédients
        const nextLines = L.slice(i + 1, endIng).filter((x) => !x.blank).slice(0, 3);
        if (!hasQty(t) && t.length <= 30 && !/[.!?,;]$/.test(t) && (i === 0 || L[i - 1].blank) && nextLines.length >= 2 && nextLines.filter((x) => isIngLine(x.text)).length >= 2 && !isStepStart(t)) {
          section = t; last = null; continue;
        }
        // une remarque (« Prendre le plat rouge ») au milieu des ingrédients : on la saute
        if (isStepStart(t) && nextLines.filter((x) => isIngLine(x.text)).length >= 2) { last = null; continue; }
        if (last && !l.bullet && /^[a-zà-ÿ(]/.test(t) && !hasQty(t) && !isStepStart(t) && t.length <= 60 && !/[.!]$/.test(last.raw) && last.raw.length + t.length < 200 && looksCut(last.raw, t)) {
          last.raw += " " + t; Object.assign(last.ing, parseIngredient(last.raw)); continue;
        }
        if ((l.bullet || i > iIng + 1) && isStepStart(t) || iStep < 0 && (looksLikeStep(t) || OCR_STEP_START.test(t) && !hasQty(t.replace(OCR_STEP_START, "")) && t.length > 30)) { endIng = i; break; }
        const openParen = last && /\([^)]*$/.test(last.raw);
        if (last && !l.bullet && !hasQty(t) && /^[a-zà-ÿ(]/.test(t) && (openParen || (!/,$/.test(last.raw) && looksCut(last.raw, t))) && last.raw.length + t.length < (openParen ? 260 : 120)) {
          last.raw += " " + t; Object.assign(last.ing, parseIngredient(last.raw)); continue; // suite de la ligne précédente
        }
        const items = !hasQty(t) && t.includes(",") && t.length <= 70 ? splitItems(t)
          : t.split(/[,;]\s+(?=\d)/).map((x) => x.replace(/[\s,;.]+$/, "")).filter(Boolean); // « 250 g de beurre, 250 g de farine »
        for (const it of items) {
          const ing = { ...parseIngredient(it), section: section || undefined };
          ingredients.push(ing);
          last = { raw: it, ing };
        }
      }
    }

    // 4. Étapes
    let stepFrom = iStep >= 0 && iStep === endIng ? iStep + 1 : endIng; // étapes repérées avant un titre (« LA RECETTE ») : on part de là
    const steps = [];
    let cur = null, stepSection, markedSteps = 0;
    const flush = () => { if (cur && normSpace(cur.text).length >= 8) steps.push({ text: normSpace(cur.text), section: cur.section }); cur = null; };
    let newPara = true;
    for (let i = stepFrom; i < L.length; i++) {
      const l = L[i];
      if (l.blank) { newPara = true; continue; }
      const t = l.text;
      if (OCR_STOP.test(t)) break;
      if (OCR_STEP_HEAD.test(t.replace(/\s*:\s*$/, ""))) { flush(); newPara = true; continue; } // « Préparation », « LA RECETTE » : nouvelle partie
      if (isTimeLine(t)) continue;
      if (isSection(t) && t.length <= 45) { flush(); stepSection = t.replace(/\s*:\s*$/, ""); newPara = true; continue; }
      { // petit titre seul en début de paragraphe, suivi d'une phrase : sous-partie (« Béchamel rapide », « Montage »)
        const nx = L.slice(i + 1).find((x) => !x.blank);
        if (newPara && t.length <= 30 && t.split(" ").length <= 4 && !/[.!?,;:]$/.test(t) && !hasQty(t) && !isStepStart(t) && !OCR_STEP_START.test(t) && nx && nx.text.length > 40 && !L[i + 1]?.blank) {
          flush(); stepSection = t; newPara = true; continue;
        }
      }
      const numbered = OCR_STEP_START.test(t) && !isIngLine(t.replace(OCR_STEP_START, ""));
      const prevEnded = cur && /[.!]$/.test(cur.text);
      if (numbered || l.bullet) markedSteps++;
      if (!cur || numbered || l.bullet || (newPara && prevEnded) || (prevEnded && /^[A-ZÀ-Ý]/.test(t) && cur.text.length > 160)) {
        flush();
        cur = { text: t.replace(OCR_STEP_START, ""), section: stepSection || undefined };
      } else {
        cur.text += " " + t;
      }
      newPara = false;
    }
    flush();
    // Texte en bloc (cahier manuscrit, pas de numéros) : une étape par phrase, les phrases très courtes restent avec la suivante
    if (markedSteps < 2 && steps.some((st) => st.text.length > 150)) {
      const out = [];
      for (const st of steps) {
        const sentences = st.text.split(/(?<=[.!])\s+(?=[A-ZÀ-Ý])/);
        let acc = "";
        for (const s0 of sentences) {
          acc = acc ? acc + " " + s0 : s0;
          if (acc.length >= 45) { out.push({ text: acc, section: st.section }); acc = ""; }
        }
        if (acc) {
          const prev = out[out.length - 1];
          if (prev && prev.section === st.section && acc.length < 30) prev.text += " " + acc;
          else out.push({ text: acc, section: st.section });
        }
      }
      steps.splice(0, steps.length, ...out);
    }

    // Paragraphe qui ne donne aucune consigne (« par Norma Pielli… Nous l'avons testée… ») : présentation, pas une étape
    const instructs = (sentence) => {
      const w = sentence.replace(/^[^a-zà-ÿ]+/i, "").split(/\s+/).slice(0, 7);
      return OCR_STEP_START.test(sentence) || w.some((x) => IMPERATIVE.test(x) || /^(?:faire|mettre|laisser|prendre|battre|cuire|fondre|remettre)$/i.test(x)
        || /^[a-zàâçéèêëîïôûùüÿœ']{3,}(?:er|ir)$/i.test(x.replace(/^[ldsmtcj]'/i, "").replace(/[,.;:!]+$/, "")));
    };
    const intro = [];
    if (steps.length >= 2) {
      const doing = steps.map((st) => st.text.split(/(?<=[.!?])\s+/).some(instructs));
      if (doing.filter(Boolean).length >= 2) {
        for (let k = steps.length - 1; k >= 0; k--) if (!doing[k]) intro.unshift(steps.splice(k, 1)[0].text);
      }
    }

    // ustensiles mêlés aux ingrédients (« 1 couteau d'office », « 1 saladier ») : retirés
    const UTENSIL = /^(?:\d+\s+)?(?:grands?\s+|petits?\s+)?(?:couteaux?|saladiers?|rouleaux? [àa] p[âa]tisserie|assiettes?|sauci[èe]res?|plats? [àa] (?:gratin|four|tarte)|moules?|casseroles?|po[êe]les?|fouets?|spatules?|planches?|[ée]conomes?|mixeurs?|robots?|tamis|passoires?|bols?|cercles?|plaques?|cocottes?|sauteuses?|marmites?|ramequins?|poches? [àa] douille|douilles?|thermom[èe]tres?|balances?|batteurs?|r[âa]pes?|louches?|[ée]cumoires?)\b/i;
    for (let k = ingredients.length - 1; k >= 0; k--) if (UTENSIL.test(ingredients[k].raw || "")) ingredients.splice(k, 1);
    for (const ing of ingredients) {
      const raw = ing.raw || "";
      if ((raw.match(/\(/g) || []).length > (raw.match(/\)/g) || []).length) Object.assign(ing, parseIngredient(raw + ")"), { section: ing.section });
    }

    if (!ingredients.length && !steps.length) return null;

    // Mots mal lus dans les ingrédients (« fäfine ») : corrigés d'après les mêmes mots, mieux lus, dans les étapes
    const plain = (w) => w.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const dist = (a, b) => {
      if (Math.abs(a.length - b.length) > 2) return 9;
      const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
      for (let j = 1; j <= b.length; j++) d[0][j] = j;
      for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++)
        d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      return d[a.length][b.length];
    };
    const vocab = new Map();
    for (const st of steps) for (const w of st.text.match(/[a-zà-ÿœ]{4,}/gi) || []) vocab.set(plain(w), w.toLowerCase());
    const ocr = !!(opts.lines && opts.lines.length); // seulement pour un texte lu sur une photo
    if (ocr && vocab.size) for (const ing of ingredients) {
      const fixed = (ing.raw || "").replace(/[a-zà-ÿœ]{4,}/gi, (w) => {
        const p = plain(w);
        const strange = /[äöåøßãõ]/i.test(w);
        if (!strange) return w; // seuls les mots avec des lettres étrangères au français (« fäfine ») sont corrigés
        let best = null, bd = 9;
        for (const [k, v] of vocab) {
          if (/(?:ez|ons|ent)$/.test(k)) continue; // jamais vers un verbe conjugué (« poivre » → « poivrez »)
          const dd = k[0] === p[0] ? dist(p, k) : 9;
          if (dd < bd) { bd = dd; best = v; }
        }
        return best && bd <= (p.length >= 8 ? 2 : 1) ? best : w;
      });
      if (fixed !== ing.raw) Object.assign(ing, parseIngredient(fixed), { section: ing.section });
    }

    // 5. Titre : la ligne écrite le plus gros en haut de la 1re photo, sinon la 1re ligne de texte
    const firstMark = [iIngHead >= 0 ? iIngHead : iIng + 1, iStep].filter((i) => i >= 0);
    const headLimit = firstMark.length ? Math.min(...firstMark) : Math.min(L.length, 6);
    const headTexts = L.slice(0, Math.max(0, headLimit)).filter((l) => !l.blank).map((l) => l.text)
      .filter((t) => /[a-zà-ÿ]{3}/i.test(t) && t.length <= 90 && !isTimeLine(t) && !hasQty(t));
    const titleOk = (t) => !/^(?:la\s+)?recettes?\s*:?$/i.test(t) && !(/^[A-ZÀ-Ý]{2,8}$/.test(t)) && /[a-zà-ÿ]{3}/i.test(t);
    for (let k = headTexts.length - 1; k >= 0; k--) if (!titleOk(headTexts[k])) headTexts.splice(k, 1);
    let title = headTexts[0];
    const big = (opts.lines || []).filter((x) => x.photo === 0 && x.h > 0).slice(0, 12)
      .map((x) => ({ t: normSpace(x.text).replace(OCR_BULLET, ""), h: x.h }))
      .filter((x) => headTexts.includes(x.t));
    if (big.length) {
      const top = big.reduce((a, b) => (b.h > a.h * 1.15 ? b : a));
      const k = big.indexOf(top);
      let from = k, to = k; // lignes voisines écrites presque aussi gros : même titre
      while (from > 0 && big[from - 1].h >= top.h * 0.6) from--;
      while (to < big.length - 1 && big[to + 1].h >= top.h * 0.6 && big[to + 1].t.length <= 40 && !/\d/.test(big[to + 1].t)) to++;
      while (from < k && /\d/.test(big[from].t)) from++;
      title = big.slice(from, to + 1).map((x) => x.t.replace(/[.:]+$/, "")).join(" ");
    }

    // 6. Portions et temps
    const serv = /pour\s+(\d{1,2})(?:\s*(?:à|-|–)\s*\d{1,2})?\s*(?:personnes?|pers\b|parts?|portions?|gourmands?|convives?)/i.exec(fullText)
      || /(?:proportions?|quantit[ée]s?)\s+pour\s+(\d{1,3})\s+[a-zà-ÿ]{3,}/i.exec(fullText);
    const timeAfter = (word) => {
      const m = new RegExp(`${word}\\s*:?\\s*((?:\\d+\\s*(?:h|heures?|min(?:utes?)?|mn)\\s*\\d*\\s*)+)`, "i").exec(fullText);
      return m ? parseDuration(m[1]) : null;
    };
    const prepTimeMin = timeAfter("pr[ée]paration");
    const cookTimeMin = timeAfter("cuisson");
    return {
      title: title ? (t0 => t0.charAt(0).toUpperCase() + t0.slice(1))((title === title.toUpperCase() && /[A-ZÀ-Ý]{3}/.test(title) ? title.charAt(0) + title.slice(1).toLowerCase() : title).replace(/[.:]+$/, "")) : "Recette en photo",
      siteName: "Photo",
      servings: serv ? Number(serv[1]) : null,
      yieldText: serv ? normSpace(serv[0]) : undefined,
      prepTimeMin, cookTimeMin,
      totalTimeMin: totalOf(prepTimeMin, cookTimeMin, null),
      description: intro.length ? intro.join(" ") : undefined,
      ingredients,
      steps,
      extractedVia: "photo",
      extractedAt: new Date().toISOString(),
    };
  }

  // ── Réponse IA → recette (validation défensive) ────────────────
  const asNum = (v) => (v == null || v === "" ? null : Number.isFinite(Number(v)) ? Number(v) : parseDuration(v));
  const asStr = (v) => (typeof v === "string" && v.trim() ? v.trim() : undefined);

  function aiToRecipe(ai, sourceUrl, meta) {
    const ingredients = Array.isArray(ai.ingredients) ? ai.ingredients.filter((s) => typeof s === "string") : [];
    const steps = Array.isArray(ai.steps) ? ai.steps : [];
    const prepTimeMin = parseDuration(asNum(ai.prepTimeMinutes));
    const cookTimeMin = parseDuration(asNum(ai.cookTimeMinutes));
    return {
      title: asStr(ai.title) || meta.title || "Recette sans titre",
      description: asStr(ai.description) || meta.description,
      image: meta.image, sourceUrl, siteName: meta.siteName,
      servings: parseServings(asNum(ai.servings)).servings,
      yieldText: asStr(ai.yieldText),
      prepTimeMin, cookTimeMin,
      totalTimeMin: totalOf(prepTimeMin, cookTimeMin, parseDuration(asNum(ai.totalTimeMinutes))),
      ingredients: ingredients.map((s) => s.trim()).filter(Boolean).map((s) => {
        const m = /^\[([^\]]{1,60})\]\s*(.+)$/.exec(s); // "[Pour la pâte] 250 g de farine"
        return m ? { ...parseIngredient(m[2]), section: m[1].trim() } : parseIngredient(s);
      }),
      steps: steps
        .map((s) => (typeof s === "string" ? { text: s } : s || {}))
        .map((s) => ({ text: asStr(s.text) || "", section: asStr(s.section) }))
        .filter((s) => s.text),
      extractedVia: "llm",
      extractedAt: new Date().toISOString(),
    };
  }

  function mergeRecipes(base, ai, via = "llm") {
    return {
      ...base,
      ingredients: base.ingredients.length ? base.ingredients : ai.ingredients,
      steps: base.steps.length ? base.steps : ai.steps,
      servings: base.servings ?? ai.servings,
      yieldText: base.yieldText ?? ai.yieldText,
      prepTimeMin: base.prepTimeMin ?? ai.prepTimeMin,
      cookTimeMin: base.cookTimeMin ?? ai.cookTimeMin,
      totalTimeMin: base.totalTimeMin ?? ai.totalTimeMin,
      description: base.description ?? ai.description,
      extractedVia: via,
    };
  }

  // ── Appels au relais ───────────────────────────────────────────
  const AI_PATHS = new Set(["/ia", "/photo", "/video", "/voix", "/cle", "/accord"]);
  /** Recette écrite en texte (e-mail, note) remise en forme par l'IA du relais (Gemini). */
  async function textToRecipeAI(text, onProgress = () => {}) {
    const clean = String(text || "").trim().slice(0, 30000);
    if (clean.length < 100) throw new ExtractError("NO_RECIPE", "Texte trop court pour l'IA.");
    onProgress(`Analyse par l'IA (${clean.length.toLocaleString("fr-FR")} caractères, 5 à 30 s)…`, "run");
    const res = await callWorker("/ia", { url: "", title: "Recette copiée (e-mail ou note)", text: clean });
    const ai = res.recipe && res.recipe.found !== false ? aiToRecipe(res.recipe, undefined, { siteName: "Texte" }) : null;
    if (!ai || (!ai.ingredients.length && !ai.steps.length)) throw new ExtractError("NO_RECIPE", "L'IA n'a pas trouvé de recette dans ce texte.");
    ai.aiProvider = res.provider;
    onProgress(`Recette mise en forme par ${PROVIDER_NAMES[res.provider] || "l'IA"}`, "ok");
    return ai;
  }

  async function callWorker(path, body, opts = {}) {
    const workerUrl = getWorkerUrl();
    if (!workerUrl) throw new ExtractError("NO_RELAY", "Le service Let Us Cook n'est pas disponible pour le moment.");
    // Limite de temps : sans elle, une demande coupée par la mise en veille du téléphone laissait l'appli attendre sans fin
    const ctl = new AbortController(), max = AI_PATHS.has(path) || path.startsWith("/transfert/") ? 170000 : 70000;
    const timer = setTimeout(() => ctl.abort(), max);
    try { return await callWorkerOnce(workerUrl, path, body, opts, ctl.signal); } finally { clearTimeout(timer); }
  }
  async function callWorkerOnce(workerUrl, path, body, opts, signal) {
    const tooLong = () => new ExtractError("TIMEOUT", "Le service Let Us Cook met trop de temps à répondre. Réessayez dans un moment.");
    let res;
    try {
      res = await fetch(workerUrl + path, {
        method: "POST", signal,
        headers: {
          "content-type": "application/json",
          ...(APP && APP.key ? { "x-app-key": APP.key } : {}),
          ...(AI_PATHS.has(path) && (opts.userKey || userAiKey()) ? { "x-user-ai-key": opts.userKey || userAiKey() } : {}),
          ...(AI_PATHS.has(path) && !opts.userKey && !userAiKey() && sharedAi() ? { "x-carnet-ai": `${sharedAi().id}.${sharedAi().token}` } : {}),
        },
        body: JSON.stringify(body),
      });
    } catch {
      if (signal.aborted) throw tooLong();
      if (navigator.onLine === false) {
        throw new ExtractError("OFFLINE", "Pas de connexion : l'extraction nécessite Internet (vos recettes enregistrées restent disponibles).");
      }
      throw new ExtractError(
        "RELAY_UNREACHABLE",
        "Impossible de joindre le service Let Us Cook pour le moment. Vérifiez votre connexion Internet, puis réessayez.",
      );
    }
    let raw = "", readFailed = false;
    try { raw = await res.text(); } catch { readFailed = true; }
    if (signal.aborted) throw tooLong();
    let data = null;
    try { data = JSON.parse(raw.trim()); } catch { /* réponse coupée ou illisible */ }
    if (!data && res.ok) {
      throw new ExtractError("RELAY_CUT", readFailed || !raw.trim()
        ? "La réponse du relais a été coupée avant la fin (lecture trop longue). Réessayez ; si ça recommence, vérifiez que le relais est bien à jour."
        : `Réponse illisible du relais : ${raw.trim().slice(0, 120)}`);
    }
    if (!res.ok || !data || data.ok === false) {
      throw new ExtractError(data?.error?.code || "FETCH_FAILED", data?.error?.message || `Erreur du relais (${res.status}).`);
    }
    return data;
  }

  /** Texte collé : accepte aussi "Gâteau au yaourt https://…" (partage iOS). */
  function parseTargetUrl(input) {
    const s = String(input || "").trim();
    if (!s) throw new ExtractError("INVALID_URL", "Collez l'adresse (URL) d'une recette.");
    const m = /https?:\/\/[^\s<>"']+/i.exec(s);
    try {
      const u = new URL(m ? m[0] : `https://${s}`);
      if (!/^https?:$/.test(u.protocol) || !u.hostname.includes(".")) throw new Error();
      const vid = youtubeId(u.href);
      return vid ? `https://www.youtube.com/watch?v=${vid}` : u.toString(); // une seule adresse par vidéo (youtu.be, shorts…)
    } catch {
      throw new ExtractError("INVALID_URL", "Cette adresse n'est pas valide.");
    }
  }

  /** Analyse d'un HTML déjà récupéré (sans réseau) : utile aussi pour les tests. */
  /**
   * Analyse d'un HTML déjà récupéré (sans réseau). `log(message, état)` reçoit chaque étape.
   * états : "run" (en cours), "ok", "info", "warn", "error".
   */
  function extractFromHtml(html, sourceUrl, log = () => {}) {
    const doc = new DOMParser().parseFromString(html, "text/html"); // DOMParser n'exécute aucun script
    const meta = getPageMeta(doc, sourceUrl);
    const isComplete = (r) => !!r && r.ingredients.length > 0 && r.steps.length > 0;
    const counts = (r) => `${r.ingredients.length} ingrédient${r.ingredients.length > 1 ? "s" : ""}, ${r.steps.length} étape${r.steps.length > 1 ? "s" : ""}`;

    log("Recherche des données structurées de la recette (schema.org)…", "run");
    const candidates = findJsonLdRecipes(doc);
    const bestNode = candidates.length ? pickBestCandidate(candidates) : null;
    let recipe = bestNode ? jsonLdToRecipe(bestNode, sourceUrl, meta) : null;
    // Certains sites (ex. papillesetpupilles.fr) mettent dans schema.org de simples mots-clés (« Carottes », « Chorizo »)
    // au lieu des vraies lignes d'ingrédients : sans aucune quantité, on préfère la liste écrite dans la page.
    let weakIngredients = null;
    if (recipe && recipe.ingredients.length >= 2 && recipe.ingredients.every((i) => i.quantity == null && !i.unit)) {
      weakIngredients = recipe.ingredients;
      recipe = { ...recipe, ingredients: [] };
      log("Données structurées : ingrédients sans quantités, lecture de la liste de la page", "warn");
    }
    if (isComplete(recipe)) log(`Données structurées trouvées : ${counts(recipe)}`, "ok");
    else if (recipe) log(`Données structurées incomplètes (${counts(recipe)})`, "warn");
    else log("Pas de données structurées sur cette page", "info");

    // Pas de JSON-LD exploitable : lecture du texte libre, toujours sans IA
    if (!isComplete(recipe)) {
      log("Lecture du texte de la page (sans IA)…", "run");
      let found = null;
      try { found = extractHeuristic(doc, sourceUrl, meta); } catch (err) { console.warn("lecture texte libre", err); }
      if (found) {
        recipe = recipe ? mergeRecipes(recipe, found, "html") : found;
        log(`Recette reconnue dans le texte : ${counts(found)}`, "ok");
      } else {
        log("Recette non reconnue dans le texte", "info");
      }
      if (weakIngredients && recipe && !recipe.ingredients.length) recipe = { ...recipe, ingredients: weakIngredients }; // mieux que rien
    }
    if (recipe && !recipe.difficulty) {
      try { recipe.difficulty = findDifficultyInPage(doc); } catch { /* facultatif */ }
    }
    if (recipe) {
      try { recipe.chef = detectChef(bestNode, doc, meta); } catch { /* facultatif */ }
      if (recipe.chef) log(`Recette du chef ${recipe.chef}`, "info");
    }
    return { recipe, complete: isComplete(recipe), meta, getText: () => extractMainText(doc) };
  }

  const PROVIDER_NAMES = { gemini: "Gemini", mistral: "Mistral", anthropic: "Claude", openai: "ChatGPT", apple: `l'${LOCAL_AI}` };

  /** onProgress(message, état) est appelé à chaque étape (journal affiché dans l'appli). */
  /*
   * Découpage des étapes : certains sites (et certaines lectures de photo) donnent toute la préparation en un bloc.
   * Let Us Cook veut des étapes courtes, à suivre une par une : on coupe sur les retours à la ligne et les numéros
   * (« 1. … 2. … », « Étape 2 »), puis les blocs encore longs en groupes de phrases (≈ 1 ou 2 actions chacun).
   */
  const STEP_MAX = 230;
  function splitSteps(steps) {
    if (!Array.isArray(steps)) return steps;
    const out = [];
    for (const st of steps) {
      const text = String((st && st.text) || st || "").trim();
      if (!text) continue;
      const keep = (t) => out.push({ ...(typeof st === "object" ? st : {}), text: t.charAt(0).toUpperCase() + t.slice(1) });
      // 1. coupures explicites : lignes, puces, numéros d'étape
      let parts = text.split(/\s*\n+\s*/)
        .flatMap((t) => t.split(/\s+(?=(?:[ÉE]tape\s*\d{1,2}\s*[:.)-]|\d{1,2}\s*[.)]\s+[A-ZÀ-Ý]|[•●▪]\s*))/i))
        .map((t) => t.replace(/^(?:[ÉE]tape\s*\d{1,2}\s*[:.)-]\s*|\d{1,2}\s*[.)]\s+|[•●▪-]\s*)/i, "").trim())
        .filter((t) => t.length >= 3);
      if (!parts.length) parts = [text];
      // 2. blocs trop longs : groupes de phrases (on ne coupe pas « th. 6 », « env. 10 min »…)
      for (const part of parts) {
        if (part.length <= STEP_MAX) { keep(part); continue; }
        const sentences = part.split(/(?<=[.!?…])\s+(?=[A-ZÀ-Ý«"])/).map((x) => x.trim()).filter(Boolean);
        if (sentences.length < 2) { keep(part); continue; }
        let cur = "";
        for (const sen of sentences) {
          if (cur && (cur + " " + sen).length > STEP_MAX * 0.65) { keep(cur); cur = sen; }
          else cur = cur ? `${cur} ${sen}` : sen;
        }
        if (cur) keep(cur);
      }
    }
    return out.length ? out : steps;
  }

  // ── Vidéos YouTube ──────────────────────────────────────────────
  /*
   * La description donne souvent les ingrédients (parfois les étapes) : elle est lue ici, sans IA. Les étapes dites dans
   * la vidéo sont écrites par Gemini, qui lit une vidéo publique à partir de son adresse (clé de l'utilisateur ou clé
   * partagée du carnet). C'est la seule IA qui sait le faire : elle sert donc ici quel que soit le choix des réglages.
   */
  function youtubeId(url) {
    try {
      const u = new URL(url), h = u.hostname.toLowerCase().replace(/^(?:www|m|music)\./, "");
      const id = h === "youtu.be" ? u.pathname.split("/")[1]
        : /^youtube(?:-nocookie)?\.com$/.test(h) ? (u.searchParams.get("v") || (/^\/(?:shorts|embed|live|v)\/([^/]+)/.exec(u.pathname) || [])[1]) : "";
      return /^[A-Za-z0-9_-]{11}$/.test(id || "") ? id : "";
    } catch { return ""; }
  }
  /** Même lecture que le relais (lib/video.php), pour une page lue par le téléphone. */
  function videoFromPage(html, id) {
    const at = html.indexOf(`"videoDetails":{"videoId":"${id}"`);
    if (at < 0) return null;
    const part = html.slice(at, at + 60000);
    const str = (key) => { const m = new RegExp(`"${key}":("(?:[^"\\\\]|\\\\.)*")`).exec(part); try { return m ? JSON.parse(m[1]) : ""; } catch { return ""; } };
    const title = str("title");
    return title ? { id, title, author: str("author"), description: str("shortDescription"), seconds: Number(str("lengthSeconds")) || 0, image: `https://i.ytimg.com/vi/${id}/hqdefault.jpg` } : null;
  }
  async function fetchVideo(id) {
    const page = `https://www.youtube.com/watch?v=${id}`;
    let video = null, partial = true, error = null;
    try { const r = await callWorker("/youtube", { id }); video = r.video; partial = !!r.partial; }
    catch (err) {
      if (err.code === "VIDEO_REFUSED" || err.code === "OFFLINE" || err.code === "RELAY_UNREACHABLE") throw err;
      error = err;
      if (err.code === "NOT_FOUND") { // relais pas encore à jour : la page entière
        try { video = videoFromPage((await callWorker("/page", { url: page })).html, id); partial = !video; } catch { /* */ }
      }
    }
    if (partial && canPhoneFetch()) { try { video = videoFromPage((await phoneFetch(page)).html, id) || video; } catch { /* */ } }
    if (!video) throw error && error.code !== "NOT_FOUND" ? error : new ExtractError("FETCH_FAILED", "YouTube ne répond pas pour le moment. Réessayez dans un instant.");
    return video;
  }

  const VIDEO_ING = /\bingr[ée]dients?\b|^(?:ce qu['’])?il (?:vous |te |nous )?faut\b/i;
  const VIDEO_STEP = /^(?:la\s+|les\s+)?(?:pr[ée]parations?|[ée]tapes?|instructions?|r[ée]alisation|d[ée]roul[ée]|m[ée]thode|recette|progression|directions?|method|steps?)(?:\s+(?:de|du|des|pour)\s.{2,40})?\s*:?$/i;
  const VIDEO_STOP = /https?:\/\/|www\.|@\w|^#|\b(?:abonne|instagram|tiktok|facebook|snapchat|mat[ée]riel|musique|music|partenariat|code promo|newsletter|mon livre|mes livres|suivez|suis[- ]moi|retrouve|chapitres?|sommaire|contact|cr[ée]dits?|subscribe|follow)/i;
  /** Description d'une vidéo → { ingredients, steps, servings } (sans IA). */
  function readVideoDescription(text) {
    const lines = String(text || "").normalize("NFC").replace(/\r/g, "").split("\n").map((raw) => {
      const t = raw.replace(/[\u200b-\u200f\ufe0f\u20e3]/g, "").replace(/\p{Extended_Pictographic}|[\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/gu, " ").replace(/\s+/g, " ").trim();
      const bullet = /^[-–—•●▪■◦·*✓✔→>]\s*(?=\S)/.test(t);
      return { t: t.replace(/^[-–—•●▪■◦·*✓✔→>]+\s*/, "").trim(), bullet, blank: !t };
    });
    const out = { ingredients: [], steps: [], servings: null };
    const serv = /(?:pour|serves?|portions?\s*:?)\s*(?:environ\s*)?(\d{1,2})(?:\s*(?:à|-|–)\s*\d{1,2})?\s*(personnes?|pers\b|parts?|portions?|people)?/i;
    let mode = "", section = "", afterBlank = true;
    for (let i = 0; i < lines.length; i++) {
      const { t, bullet, blank } = lines[i];
      if (blank || !/[\p{L}\d]/u.test(t)) { afterBlank = true; continue; }
      const start = afterBlank; afterBlank = false;
      if (t.length < 90 && !hasQty(t.replace(serv, "")) && (VIDEO_ING.test(t) || mode === "ing")) { const m = serv.exec(t); if (m && (m[2] || VIDEO_ING.test(t)) && !out.servings) out.servings = Number(m[1]); }
      // rubriques
      if (VIDEO_STEP.test(t) && t.length < 60) { mode = "step"; section = ""; continue; }
      if (VIDEO_ING.test(t) && !bullet && t.length < 260) {
        const [head, ...rest] = t.split(":"), inline = rest.join(":").trim();
        if (head.length > 80 || (/[.!?]\s*$/.test(t) && !inline)) continue; // simple phrase (« la liste des ingrédients est en bas. »)
        mode = "ing"; section = "";
        const pour = /ingr[ée]dients?\s+(?:pour|de|du|des)\s+(?:la\s+|le\s+|les\s+|l['’])?([^\d(]{3,40})$/i.exec(head.trim());
        if (pour) section = pour[1].trim();
        if (inline) for (const it of inline.split(/\s*[,;•]\s*/)) if (it) out.ingredients.push({ ...parseIngredient(it), ...(section ? { section } : {}) });
        continue;
      }
      if (!mode) continue;
      if (VIDEO_STOP.test(t) || /^\d{1,2}:\d{2}/.test(t)) { if ((mode === "ing" ? out.ingredients : out.steps).length) mode = ""; continue; }
      if (mode === "ing") {
        if (t.length > 110 || (/[.!]\s+\p{Lu}/u.test(t) && !hasQty(t))) { if (out.ingredients.length) mode = ""; continue; }
        const next = lines.slice(i + 1).find((l) => !l.blank);
        const heading = !bullet && !hasQty(t) && t.length <= 45 && (/:$/.test(t) || (start && next && !VIDEO_STOP.test(next.t) && (next.bullet || hasQty(next.t))));
        if (heading) { section = t.replace(/\s*:$/, ""); continue; }
        if (!bullet && !hasQty(t) && start && out.ingredients.length) { mode = ""; continue; } // nouveau paragraphe : fin de la liste
        out.ingredients.push({ ...parseIngredient(t), ...(section ? { section } : {}) });
      } else {
        const s = t.replace(/^(?:[ée]tape\s*)?\d{1,2}\s*[.):–-]\s*/i, "");
        if (s.length <= 45 && /:$/.test(s)) { section = s.replace(/\s*:$/, ""); continue; }
        if (s.length >= 12) out.steps.push({ text: s, ...(section ? { section } : {}) });
      }
    }
    if (out.ingredients.length < 2) { // liste sans titre : au moins 3 lignes courtes avec une quantité
      out.ingredients = lines.filter((l) => !l.blank && l.t.length < 60 && !VIDEO_STOP.test(l.t) && !/^\d{1,2}:\d{2}|^\d{1,2}\s*[.):]/.test(l.t) && hasQty(l.t)).map((l) => parseIngredient(l.t));
      if (out.ingredients.length < 3) out.ingredients = [];
    }
    if (out.steps.length < 2) out.steps = [];
    return out;
  }

  /** Gemini écoute la vidéo : 3 essais au plus ; le relais garde un travail commencé si la connexion est coupée. */
  async function videoWithGemini(video, log) {
    let mode = "normal", model = "main";
    for (let n = 1; ; n++) {
      try {
        const res = await callWorker("/video", { id: video.id, title: video.title, text: video.description, seconds: video.seconds, mode, model });
        return res.recipe && res.recipe.found !== false ? res.recipe : null;
      } catch (err) {
        if (err.code === "NOT_FOUND") err.message = "la lecture des vidéos arrive avec la prochaine mise à jour du service Let Us Cook.";
        if (n >= 3 || navigator.onLine === false) throw err;
        if (err.code === "RECITATION" && mode === "normal") mode = "compact";
        else if (["LLM_TIMEOUT", "LLM_BUSY", "LLM_FAILED"].includes(err.code) && model === "main") model = "lite";
        else if (!["RELAY_CUT", "RELAY_UNREACHABLE", "TIMEOUT"].includes(err.code)) throw err;
        log("Lecture par Gemini : nouvel essai…", "run");
      }
    }
  }

  async function extractVideo(id, log) {
    log("Ouverture de la vidéo YouTube…", "run");
    let video;
    try { video = await fetchVideo(id); } catch (err) { log(err.message, "error"); throw err; }
    log(`Vidéo trouvée : ${video.title}`, "ok");
    const title = normSpace(video.title.replace(/\p{Extended_Pictographic}|[\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}\ufe0f\u200d]/gu, " ").replace(/(?:\s#[\p{L}\d_]+)+\s*$/u, ""));
    const author = normSpace(String(video.author || "").replace(/ ?[\u0301\u00b4]/g, "'"));
    const meta = { title: title || "Recette en vidéo", image: safeImage(video.image, id), siteName: author ? `${author} · YouTube` : "YouTube" };
    const sourceUrl = `https://www.youtube.com/watch?v=${id}`;
    const desc = readVideoDescription(video.description);
    const base = {
      title: meta.title, description: undefined, image: meta.image, sourceUrl, siteName: meta.siteName, servings: desc.servings ?? null,
      ingredients: desc.ingredients, steps: desc.steps, extractedVia: "video", extractedAt: new Date().toISOString(),
    };
    if (desc.ingredients.length) log(`Description lue : ${desc.ingredients.length} ingrédients, ${desc.steps.length} étapes`, "ok");
    if (desc.ingredients.length >= 3 && desc.steps.length >= 3) { log("Terminé sans IA (description de la vidéo)", "ok"); return { recipe: base, warnings: [] }; }
    let why = "";
    if (!noAI()) {
      log("Lecture par Gemini : écoute de la vidéo…", "run");
      try {
        const raw = await videoWithGemini(video, log);
        const ai = raw ? aiToRecipe(raw, sourceUrl, meta) : null;
        if (ai && (ai.steps.length || ai.ingredients.length)) {
          // la description fait foi : si Gemini a oublié des ingrédients, on garde la liste écrite
          const ingredients = ai.ingredients.length >= desc.ingredients.length * 0.8 ? ai.ingredients : desc.ingredients;
          const recipe = { ...ai, title: meta.title, ingredients, steps: ai.steps.length ? ai.steps : desc.steps, servings: desc.servings ?? ai.servings, aiProvider: "gemini" };
          log(`Recette extraite par Gemini : ${ingredients.length} ingrédients, ${recipe.steps.length} étapes`, "ok");
          return { recipe, warnings: recipe.steps.length && ingredients.length ? [] : ["Recette incomplète : vérifiez avec la vidéo."] };
        }
        why = "Gemini n'a pas trouvé de recette dans cette vidéo.";
      } catch (err) { why = err.message; }
      log(why, "warn");
    }
    if (desc.ingredients.length || desc.steps.length) {
      return { recipe: base, warnings: [why ? `Seule la description de la vidéo a été lue : ${why}`
        : desc.steps.length ? "Recette lue dans la description de la vidéo : les ingrédients n'y sont pas écrits."
        : "Les ingrédients viennent de la description. Les étapes sont dites dans la vidéo : avec une clé Gemini (Réglages), Let Us Cook les écrit pour vous."] };
    }
    throw new ExtractError("NO_RECIPE", why || "La description de cette vidéo ne contient pas la recette. Avec une clé Gemini (Réglages), Let Us Cook écoute la vidéo et écrit la recette.");
  }
  const safeImage = (u, id) => (/^https:\/\/i\d?\.ytimg\.com\//.test(u || "") ? u : `https://i.ytimg.com/vi/${id}/hqdefault.jpg`);

  async function extractRecipe(input, onProgress = () => {}, opts = {}) {
    const r = await extractRecipeRaw(input, onProgress, opts);
    if (r && r.recipe && Array.isArray(r.recipe.steps)) r.recipe.steps = splitSteps(r.recipe.steps);
    return r;
  }
  async function extractRecipeRaw(input, onProgress = () => {}, opts = {}) {
    const mode = analysisModes().includes(opts.ai) ? opts.ai : analysisMode();
    const t0 = performance.now();
    const log = (message, status = "info") => {
      try { onProgress(message, status, Math.round(performance.now() - t0)); } catch { /* affichage */ }
    };
    const url = parseTargetUrl(input);
    const warnings = [];
    if (youtubeId(url)) return extractVideo(youtubeId(url), log);

    log(`Récupération de la page via le relais (${new URL(url).hostname})…`, "run");
    let page;
    try {
      page = await fetchPage(url);
    } catch (err) {
      log(err.message, "error");
      throw err;
    }
    log(`Page reçue (${Math.max(1, Math.round(page.html.length / 1024))} Ko)`, "ok");

    const { recipe: partial, complete, meta, getText } = extractFromHtml(page.html, page.finalUrl || url, log);
    if (complete) {
      log(partial.extractedVia === "jsonld" ? "Terminé sans IA (données structurées)" : "Terminé sans IA (lecture du texte)", "ok");
      return { recipe: partial, warnings };
    }

    const hasPartial = !!partial && (partial.ingredients.length > 0 || partial.steps.length > 0);
    if (mode === "apple") { // IA de l'iPhone : gratuite, rien ne quitte le téléphone
      const text = getText();
      if (text.length >= CONFIG.MIN_TEXT_FOR_AI) {
        log(`Analyse par l'${LOCAL_AI} (5 à 30 s)…`, "run");
        try {
          const raw = await appleRecipeFrom(text, meta.title, "page");
          let ai = raw && raw.found !== false ? aiToRecipe(raw, page.finalUrl || url, meta) : null;
          if (ai && !ai.ingredients.length && !ai.steps.length) ai = null;
          if (ai) {
            ai.aiProvider = "apple";
            log(`Recette extraite par l'${LOCAL_AI} : ${ai.ingredients.length} ingrédients, ${ai.steps.length} étapes`, "ok");
            return { recipe: partial ? mergeRecipes(partial, ai) : ai, warnings };
          }
          log(`L'${LOCAL_AI} n'a pas trouvé de recette dans la page`, "warn");
        } catch (err) {
          log(err.message, "warn");
        }
      }
      if (hasPartial) return { recipe: partial, warnings: ["Recette incomplète : vérifiez sur le site d'origine, ou réessayez avec une autre analyse."] };
      throw new ExtractError("NO_RECIPE", `L'${LOCAL_AI} n'a pas trouvé de recette sur cette page.`);
    }
    if (mode !== "gemini") { // sans IA : ce que la lecture du texte a trouvé // app App Store sans clé IA personnelle : pas d'analyse par l'IA
      if (hasPartial) {
        log("Recette partielle conservée (lecture du texte)", "warn");
        return { recipe: partial, warnings: [analysisModes().length > 1 ? "Recette incomplète sans IA : réessayez avec une analyse par l'IA." : "Recette incomplète : cette page n'est pas lisible entièrement sans IA. Vérifiez sur le site d'origine."] };
      }
      log("Pas de recette lisible sur cette page", "error");
      throw new ExtractError("NO_RECIPE", analysisModes().length > 1 ? "Pas de recette lisible sans IA sur cette page : réessayez avec une analyse par l'IA." : "Cette page ne contient pas de recette lisible automatiquement. Ouvrez-la sur le site d'origine.");
    }
    const text = getText();
    if (text.length < CONFIG.MIN_TEXT_FOR_AI) {
      if (hasPartial) {
        log("Texte trop court pour l'IA : recette partielle conservée", "warn");
        return { recipe: partial, warnings: ["Recette incomplète : le site ne fournit pas toutes les informations."] };
      }
      log("Pas assez de texte sur la page", "error");
      throw new ExtractError("NO_RECIPE", "Cette page ne contient pas de recette lisible.");
    }

    log(`Analyse par l'IA (${text.length.toLocaleString("fr-FR")} caractères envoyés, 5 à 30 s)…`, "run");
    let ai = null;
    try {
      const res = await callWorker("/ia", { url: page.finalUrl || url, title: meta.title, text });
      if (res.recipe && res.recipe.found !== false) ai = aiToRecipe(res.recipe, page.finalUrl || url, meta);
      if (ai && ai.ingredients.length === 0 && ai.steps.length === 0) ai = null;
      const who = PROVIDER_NAMES[res.provider] || "l'IA";
      if (ai) {
        ai.aiProvider = res.provider;
        log(`Recette extraite par ${who} : ${ai.ingredients.length} ingrédients, ${ai.steps.length} étapes`, "ok");
      } else {
        log(`${who} n'a pas trouvé de recette dans la page`, "warn");
      }
    } catch (err) {
      log(err.message, hasPartial ? "warn" : "error");
      if (!hasPartial) throw err;
      warnings.push("Recette incomplète : " + err.message);
    }

    if (partial && ai) return { recipe: mergeRecipes(partial, ai), warnings };
    if (ai) return { recipe: ai, warnings };
    if (hasPartial) return { recipe: partial, warnings };
    throw new ExtractError("NO_RECIPE", "Aucune recette trouvée sur cette page.");
  }

  // ── Recherche directe sur les sites de recettes (sans service tiers) ──
  /*
   * L'appli ouvre la page de résultats de recherche de chaque site (via la route /page du relais)
   * et en extrait les liens de recettes, avec leur photo.
   *
   * Pour ajouter un site : son nom, son domaine et une ou plusieurs adresses de recherche
   * (essayées dans l'ordre jusqu'à ce qu'une réponde). "recipe" (facultatif) décrit la forme
   * exacte de ses adresses de recettes ; sans lui, les liens sont reconnus automatiquement.
   */
  const enc = encodeURIComponent;
  /*
   * Liste d'origine. L'utilisateur peut la modifier dans les Réglages (enregistrée sur l'appareil).
   * urls : adresses de recherche, {q} = mots cherchés (essayées dans l'ordre).
   * recipe : forme exacte des adresses de recettes (facultatif ; sinon reconnaissance automatique).
   */
  const DEFAULT_SEARCH_SITES = [
    { id: "marmiton", name: "Marmiton", host: "www.marmiton.org", urls: ["https://www.marmiton.org/recettes/recherche.aspx?aqt={q}"], recipe: "^/recettes/recette_[\\w-]+\\.aspx$" },
    { id: "cuisineactuelle", name: "Cuisine Actuelle", host: "www.cuisineactuelle.fr", urls: ["https://www.cuisineactuelle.fr/recettes/recherche_terme.aspx?recherche={q}"], recipe: "^/recettes/[\\w-]+-\\d+$" },
    { id: "750g", name: "750g", host: "www.750g.com", urls: ["https://www.750g.com/recherche/?q={q}"], recipe: "^/[\\w-]+-r\\d+\\.htm$" },
    { id: "jdf", name: "Journal des Femmes", host: "cuisine.journaldesfemmes.fr", urls: ["https://cuisine.journaldesfemmes.fr/recette-{slug}", "https://cuisine.journaldesfemmes.fr/s/?f_libelle={q}"], recipe: "^/recette/\\d+-[\\w-]+$" },
    { id: "cuisineaz", name: "Cuisine AZ", host: "www.cuisineaz.com", urls: ["https://www.cuisineaz.com/recettes/recherche_terme.aspx?recherche={q}"], recipe: "^/recettes/[\\w-]+-\\d+\\.aspx$" },
    { id: "ricardo", name: "Ricardo", host: "www.ricardocuisine.com", urls: ["https://www.ricardocuisine.com/recherche?searchValue={q}", "https://www.ricardocuisine.com/recettes/ingredients/{slug}"], recipe: "^/recettes/\\d+-[\\w-]+$" },
    { id: "papilles", name: "Papilles et Pupilles", host: "www.papillesetpupilles.fr", urls: ["https://www.papillesetpupilles.fr/?s={q}"], recipe: "^/\\d{4}/\\d{2}/[\\w-]+\\.html/?$" },
    { id: "chefsimon", name: "Chef Simon", host: "chefsimon.com", urls: ["https://chefsimon.com/recettes/search?search_string={q}"], recipe: "^/gourmets/[\\w-]+/recettes/[\\w-]+$" },
    { id: "herve", name: "Hervé Cuisine", host: "www.hervecuisine.com", urls: ["https://www.hervecuisine.com/?s={q}"] },
    { id: "ietflp", name: "Il était une fois la pâtisserie", host: "www.iletaitunefoislapatisserie.com", urls: ["https://www.iletaitunefoislapatisserie.com/?s={q}"] },
    { id: "ptitchef", name: "Ptitchef", host: "www.ptitchef.com", urls: ["https://www.ptitchef.com/index.php?obj=feed&action=list&q={q}"], recipe: "^/recettes/[\\w-]+/[\\w-]+-fid-\\d+$" },
  ];
  // Les sites ajoutés dans une nouvelle version rejoignent aussi les listes déjà personnalisées
  const SITES_VERSION = 6;
  // Retirés : Michelin (remplacé par l'index), Madame Figaro (bloque les lectures automatiques),
  // Cuisine et Vins de France (erreur 526 : refuse les connexions du relais)
  // Elle à table (recherche faite uniquement dans le navigateur, rien de lisible) et L'Atelier des Chefs (bloque le relais) : déc. 2026
  const RETIRED_SITES = ["michelin", "madamefigaro", "cvf", "elle", "atelierdeschefs"];
  const SITES_VERSION_KEY = "zbc.sites.version";
  const SITES_REMOVED_KEY = "zbc.sites.removed";
  const SITES_KEY = "zbc.sites";

  /** "https://www.Elle.fr/Elle-a-Table" ou "elle.fr" → "www.elle.fr" / "elle.fr" */
  function normalizeHost(input) {
    const t = String(input || "").trim();
    if (!t) return "";
    try { return new URL(/^https?:\/\//i.test(t) ? t : `https://${t}`).hostname.toLowerCase(); } catch { return ""; }
  }
  /** Sans adresse de recherche connue : formats les plus courants (WordPress, puis /recherche, /search). */
  function guessSearchUrls(host) {
    return [`https://${host}/?s={q}`, `https://${host}/recherche?q={q}`, `https://${host}/search?q={q}`];
  }
  /** Liste de l'utilisateur (Réglages), sinon liste d'origine. */
  function getSearchSites() {
    try {
      const stored = JSON.parse(localStorage.getItem(SITES_KEY) || "null");
      if (Array.isArray(stored)) {
        let list = stored.filter((x) => x && x.host && !RETIRED_SITES.includes(x.id));
        if (Number(localStorage.getItem(SITES_VERSION_KEY) || 1) < SITES_VERSION) {
          const removed = JSON.parse(localStorage.getItem(SITES_REMOVED_KEY) || "[]");
          // adresses de recherche des sites d'origine mises à jour (les sites changent leurs pages de recherche)
          list = list.map((x) => { const d = DEFAULT_SEARCH_SITES.find((y) => y.id === x.id); return d ? { ...d, enabled: x.enabled } : x; });
          const ids = new Set(list.map((x) => x.id));
          list = list.concat(DEFAULT_SEARCH_SITES.filter((d) => !ids.has(d.id) && !removed.includes(d.id)).map((d) => ({ ...d, enabled: true })));
          localStorage.setItem(SITES_KEY, JSON.stringify(list));
          localStorage.setItem(SITES_VERSION_KEY, String(SITES_VERSION));
        }
        return list;
      }
    } catch { /* liste illisible : on repart de l'origine */ }
    return DEFAULT_SEARCH_SITES.map((x) => ({ ...x, enabled: true }));
  }
  /** Mémorise qu'un site d'origine a été supprimé (pour ne pas le rajouter lors d'une mise à jour). */
  function rememberRemovedSite(id) {
    try {
      const removed = JSON.parse(localStorage.getItem(SITES_REMOVED_KEY) || "[]");
      if (!removed.includes(id)) localStorage.setItem(SITES_REMOVED_KEY, JSON.stringify(removed.concat(id)));
    } catch { /* */ }
  }
  function saveSearchSites(list) {
    try { localStorage.setItem(SITES_KEY, JSON.stringify(list)); localStorage.setItem(SITES_VERSION_KEY, String(SITES_VERSION)); } catch { /* stockage indisponible */ }
  }
  function resetSearchSites() {
    try { localStorage.removeItem(SITES_KEY); localStorage.removeItem(SITES_REMOVED_KEY); } catch { /* */ }
  }
  /** Prépare un site pour la recherche (adresses → fonctions, forme des recettes → RegExp). */
  /** « Gratin dauphinois » → « gratin-dauphinois » (adresses de type /recette-gratin-dauphinois). */
  const slugOf = (q) => String(q || "").toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/œ/g, "oe").replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  function compileSite(raw) {
    let recipe = null;
    if (raw.recipe) { try { recipe = new RegExp(raw.recipe, "i"); } catch { recipe = null; } }
    const templates = (raw.urls || []).filter((t) => /\{(q|slug)\}/.test(t));
    return {
      name: raw.name || raw.host,
      host: raw.host,
      chef: !!raw.chef,
      recipe,
      url: (templates.length ? templates : guessSearchUrls(raw.host)).map((t) => (q) => t.split("{q}").join(enc(q)).split("{slug}").join(slugOf(q))),
    };
  }
  const activeSites = () => getSearchSites().filter((x) => x.enabled !== false).map(compileSite);
  const PER_SITE = 3;
  const MAX_RESULTS = 20;

  const STOP = new Set(["recette", "recettes", "avec", "sans", "pour", "les", "des", "aux", "une", "facile", "rapide", "maison"]);
  function queryWords(q) {
    return fold(q).split(/[^a-z0-9]+/).filter((w) => w.length >= 3 && !STOP.has(w)).map((w) => w.replace(/(?:s|x)$/, ""));
  }
  /** Le lien parle-t-il bien de la recette cherchée ? (écarte les "recettes populaires" des marges) */
  function matchesQuery(text, words) {
    if (!words.length) return true;
    const t = fold(text);
    const hits = words.filter((w) => t.includes(w)).length;
    // 1 ou 2 mots : tous ; au-delà : au moins 60 % ("gâteau chocolat noisette" ≈ "gâteau au chocolat")
    return words.length <= 2 ? hits === words.length : hits >= Math.ceil(words.length * 0.6);
  }
  /** Texte de lien qui n'est pas un titre de recette (« Lire plus », « Voir la recette »…). */
  const GENERIC_LINK = /^(?:lire|voir|découvrir|decouvrir|en savoir|read|see|more|plus|suite|la suite|cliquez|>|›|»|→)(?:\s|$)|^(?:lire|voir) (?:la )?(?:suite|plus|recette|l'article)|^(?:read|see) (?:more|recipe)|^(?:en )?savoir plus$/i;
  // badges posés sur les liens des listes (« Exclu A&G », « Nouveau », « Vidéo »…) : jamais un titre de recette
  const BADGE_LINK = /^(?:exclu(?:sif|sive|sivit[ée])?|nouveau(?:t[ée])?|new|vid[ée]o|premium|abonn[ée]s?|sponsoris[ée]e?|partenaire|r[ée]serv[ée]e?|offerte?|gratuite?|top|hot|coup de c(?:oe|œ)ur|[àa] la une|recette(?: de chef)?|recettes?)(?![a-zà-ÿ])[^]{0,14}$/i;
  const goodTitle = (t) => !!t && t.length >= 3 && !GENERIC_LINK.test(normSpace(t)) && !BADGE_LINK.test(normSpace(t).replace(/&amp;/g, "&"));
  /** Titre affichable d'une recette indexée : le texte du lien, sinon le titre tiré de l'adresse. */
  const indexTitle = (it) => (goodTitle(it.t) ? it.t : titleFromSlug(new URL(it.u).pathname));
  const titleFromSlug = (path) => {
    const slug = decodeURIComponent(path.split("/").filter(Boolean).pop() || "")
      .replace(/\.(aspx|html?|php)$/i, "").replace(/^recette_/, "").replace(/^\d+-|[-_]r?\d+$|-fid-\d+$/g, "").replace(/[-_]+/g, " ").trim();
    return slug ? slug.charAt(0).toUpperCase() + slug.slice(1) : "";
  };

  /** Adresse "qui ressemble à une recette" quand le site n'a pas de forme connue. */
  const NOT_RECIPE_PATH = /\/(?:recherche|search|tag|tags|categor(?:y|ie|ies)|rubrique|theme|auteur|author|page\/\d+|feed|wp-|login|compte|account|newsletter|contact|mentions|cgu|cookies?|abonnement|boutique|shop|videos?|dossiers?|selection|idees?|menus?|top-|les-meilleures)(?:[/-]|$)/i;
  function looksLikeRecipePath(path) {
    if (NOT_RECIPE_PATH.test(path) || /\/recettes?-de-/i.test(path)) return false;
    const last = path.split("/").filter(Boolean).pop() || "";
    return last.replace(/\.(aspx|html?|php)$/i, "").length >= 8 && /[a-z]-[a-z]/i.test(last);
  }

  /** Meilleure source d'une image (gère le chargement différé : data-src, srcset…). */
  function bestFromSrcset(srcset) {
    if (!srcset) return "";
    const items = srcset.split(",").map((s) => s.trim().split(/\s+/)).filter((p) => p[0]);
    if (!items.length) return "";
    const width = (p) => parseInt(p[1], 10) || 0;
    items.sort((a, b) => Math.abs(width(a) - 400) - Math.abs(width(b) - 400));
    return items[0][0];
  }
  function imageFromElement(root, base) {
    if (!root) return "";
    const nodes = [...root.querySelectorAll("img, picture source")].slice(0, 4);
    for (const el of nodes) {
      const candidates = [
        el.getAttribute("data-src"), el.getAttribute("data-lazy-src"), el.getAttribute("data-original"),
        bestFromSrcset(el.getAttribute("data-srcset")), bestFromSrcset(el.getAttribute("srcset")), el.getAttribute("src"),
      ];
      for (const c of candidates) {
        if (!c || /^data:/i.test(c) || /\.svg(?:[?#]|$)/i.test(c) || /(?:pixel|placeholder|blank|spacer|logo|avatar|icon)/i.test(c)) continue;
        try {
          const u = new URL(c.trim(), base);
          if (/^https?:$/.test(u.protocol)) return u.toString();
        } catch { /* adresse invalide */ }
      }
    }
    return "";
  }
  /** Photo d'un résultat : dans le lien lui-même, sinon dans sa "carte" (bloc qui l'entoure). */
  function imageForLink(a, base) {
    const own = imageFromElement(a, base);
    if (own) return own;
    let box = a.parentElement;
    for (let i = 0; i < 4 && box; i++, box = box.parentElement) {
      if (box.querySelectorAll("a[href]").length > 4 || (box.textContent || "").length > 700) break;
      const img = imageFromElement(box, base);
      if (img) return img;
    }
    return "";
  }

  function linksFromSearchPage(site, html, words) {
    const doc = new DOMParser().parseFromString(html, "text/html");
    const base = `https://${site.host}/`;
    const sameSite = (h) => h.replace(/^www\./, "") === site.host.replace(/^www\./, "");
    const isRecipe = (path) => (site.recipe ? site.recipe.test(path) : looksLikeRecipePath(path));
    const found = new Map(); // url → { title, image }
    const add = (href, title, image) => {
      let u;
      try { u = new URL(href, base); } catch { return; }
      if (!sameSite(u.hostname) || !isRecipe(u.pathname)) return;
      u.search = ""; u.hash = "";
      const key = u.toString();
      const clean = normSpace(title);
      const prev = found.get(key) || { title: "", image: "" };
      found.set(key, {
        title: prev.title || (clean.length >= 3 && clean.length <= 140 ? clean : ""),
        image: prev.image || image || "",
      });
    };
    // 1. Liens visibles (avec titre et photo)
    doc.querySelectorAll("a[href]").forEach((a) => {
      const title = a.getAttribute("title") || a.querySelector("h1,h2,h3,h4,[class*=title i]")?.textContent || a.textContent || a.querySelector("img[alt]")?.getAttribute("alt");
      add(a.getAttribute("href"), title || "", imageForLink(a, base));
    });
    // 2. Liens présents dans les données de la page (sites construits en JavaScript)
    const raw = html.replace(/\\\//g, "/");
    const re = new RegExp(`(?:https?://${site.host.replace(/\./g, "\\.")})?(/[\\w%./-]{6,200})`, "gi");
    for (const m of raw.matchAll(re)) if (isRecipe(m[1])) add(m[1], "", "");

    const out = [];
    for (const [url, info] of found) {
      const path = new URL(url).pathname;
      const t = info.title || titleFromSlug(path);
      if (!matchesQuery(`${t} ${path}`, words)) continue;
      out.push({ url, title: t, image: info.image || undefined, site: site.name, chefSite: site.chef || undefined });
      if (out.length >= PER_SITE) break;
    }
    return out;
  }

  const RELAY_DOWN = ["NO_RELAY", "FORBIDDEN_ORIGIN", "OFFLINE", "RELAY_UNREACHABLE"];

  async function searchOneSite(site, query, words) {
    let lastError = null;
    for (const makeUrl of site.url) {
      try {
        const page = await fetchPage(makeUrl(query));
        const links = linksFromSearchPage(site, page.html, words);
        if (links.length) return { links, error: null };
        lastError = null; // page lue mais vide : on tente l'adresse suivante
      } catch (err) {
        if (RELAY_DOWN.includes(err.code)) throw err;
        lastError = err;
      }
    }
    // Recherche du site refusée, introuvable ou sans résultat lisible : on passe par un moteur de recherche
    // (« site:www.exemple.fr gratin »), qui renvoie les mêmes pages de recettes.
    const viaEngine = await searchViaEngine(site, query, words);
    if (viaEngine.links.length) return { links: viaEngine.links, error: null, via: viaEngine.engine };
    return { links: [], error: lastError ? lastError.message : null };
  }

  // ── Recherche de secours par moteur de recherche (Bing, puis DuckDuckGo) ──
  const SEARCH_ENGINES = [
    { name: "Bing", url: (host, q) => `https://www.bing.com/search?q=${encodeURIComponent(`site:${host} ${q}`)}&setlang=fr&cc=FR&count=30` },
    { name: "DuckDuckGo", url: (host, q) => `https://html.duckduckgo.com/html/?q=${encodeURIComponent(`site:${host} ${q}`)}&kl=fr-fr` },
  ];
  /** Lien d'un moteur → vraie adresse (Bing et DuckDuckGo passent parfois par une adresse de redirection). */
  function unwrapEngineLink(href, base) {
    let u;
    try { u = new URL(href, base); } catch { return null; }
    if (/duckduckgo\.com$/.test(u.hostname) && u.searchParams.get("uddg")) {
      try { return new URL(u.searchParams.get("uddg")); } catch { return null; }
    }
    if (/bing\.com$/.test(u.hostname) && u.pathname.startsWith("/ck/")) {
      const enc = u.searchParams.get("u") || "";
      if (enc.startsWith("a1")) {
        try { return new URL(atob(enc.slice(2).replace(/-/g, "+").replace(/_/g, "/"))); } catch { return null; }
      }
      return null;
    }
    return u;
  }
  async function searchViaEngine(site, query, words) {
    const sameSite = (h) => h.replace(/^www\./, "") === site.host.replace(/^www\./, "");
    const isRecipe = (path) => (site.recipe ? site.recipe.test(path) : looksLikeRecipePath(path));
    for (const engine of SEARCH_ENGINES) {
      let page;
      try { page = await fetchPage(engine.url(site.host, query)); } catch (err) {
        if (RELAY_DOWN.includes(err.code)) throw err;
        continue;
      }
      const doc = new DOMParser().parseFromString(page.html, "text/html");
      const found = new Map();
      doc.querySelectorAll("a[href]").forEach((a) => {
        const u = unwrapEngineLink(a.getAttribute("href"), page.finalUrl || engine.url(site.host, query));
        if (!u || !sameSite(u.hostname) || !isRecipe(u.pathname)) return;
        u.search = ""; u.hash = "";
        const key = u.toString();
        // titre du résultat, sans le « - Marmiton » ou « | Ptitchef » ajouté par le site
        const t = normSpace(a.textContent).replace(/\s*[-|–—·:]\s*[^-|–—·:]{2,40}$/, "").slice(0, 140);
        if (!found.has(key) || (!goodTitle(found.get(key)) && goodTitle(t))) found.set(key, t);
      });
      const out = [];
      for (const [url, t0] of found) {
        const path = new URL(url).pathname;
        const t = goodTitle(t0) && !/^https?:/.test(t0) ? t0 : titleFromSlug(path);
        if (!matchesQuery(`${t} ${path}`, words)) continue;
        out.push({ url, title: t, image: cachedImage(url) || undefined, site: site.name, chefSite: site.chef || undefined });
        if (out.length >= PER_SITE) break;
      }
      if (out.length) return { links: out, engine: engine.name };
    }
    return { links: [] };
  }


  // ── Index des recettes de chefs ────────────────────────────────
  /*
   * Certains sites de chefs n'ont pas de moteur de recherche interrogeable : on parcourt leurs
   * listes de recettes une fois par semaine (le relais ne renvoie que les liens, quelques Ko),
   * et l'index est gardé sur l'appareil. Chaque recherche y puise instantanément.
   */
  const CHEF_CATALOGS = [
    { id: "gm-fr", name: "Gault&Millau", host: "fr.gaultmillau.com", maxPages: 40,
      page: (n) => (n === 1 ? "https://fr.gaultmillau.com/fr/collections/recettes" : `https://fr.gaultmillau.com/fr/collections/recettes?page=${n}`),
      motif: "^/fr/news/[\\w-]+$" },
    { id: "gm-ch", name: "Gault&Millau Suisse", host: "www.gaultmillau.ch", maxPages: 80,
      page: (n) => (n === 1 ? "https://www.gaultmillau.ch/fr/recettes" : `https://www.gaultmillau.ch/fr/recettes?page=${n - 1}`),
      motif: "^/fr/recettes/[\\w-]+-\\d+$" },
    { id: "lhr", name: "L'Hôtellerie Restauration", host: "www.lhotellerie-restauration.fr", maxPages: 80,
      page: (n) => (n === 1 ? "https://www.lhotellerie-restauration.fr/actualite/theme/recette" : `https://www.lhotellerie-restauration.fr/actualite/theme/recette?page=${n}`),
      motif: "^/actualite/[\\w-]+$" },
    // Arts & Gastronomie : ~2 250 recettes de chefs, rangées par « classement » (pages WordPress /page/N/)
    { id: "artsgastro", name: "Arts & Gastronomie", host: "www.arts-et-gastronomie.com", maxPages: 40,
      lists: ["bistronomique", "gastronomique", "une-etoile", "deux-etoiles", "trois-etoiles"].map((k) => (n) =>
        (n === 1 ? `https://www.arts-et-gastronomie.com/classement/${k}/` : `https://www.arts-et-gastronomie.com/classement/${k}/page/${n}/`)),
      motif: "^/recette/[\\w-]+/?$" },
    // AFTouch Cuisine : ~3 000 recettes créées ou corrigées par un chef étoilé (Patrick Asfaux), 24 par page
    { id: "aftouch", name: "AFTouch Cuisine", host: "aftouch-cuisine.com", maxPages: 40,
      lists: ["entrees", "viandes", "poissons-crustaces", "plats", "desserts", "sauces", "legumes"].map((k) => (n) =>
        (n === 1 ? `https://aftouch-cuisine.com/category/${k}` : `https://aftouch-cuisine.com/category/${k}?page=${n}`)),
      motif: "^/recette/[\\w-]+-\\d+\\.html$" },
    { id: "lefooding", name: "Le Fooding", host: "lefooding.com", maxPages: 60,
      page: (n) => (n === 1 ? "https://lefooding.com/recettes/" : `https://lefooding.com/recettes/?page=${n}`),
      motif: "^/recettes/[\\w-]+/?$" },
    { id: "doitinparis", name: "Do It in Paris (chefs)", host: "www.doitinparis.com", maxPages: 1,
      page: () => "https://www.doitinparis.com/fr/recettes/recettes-de-chefs",
      motif: "^/fr/[\\w-]+-\\d+$" },
    { id: "lhr-recettes", name: "L'Hôtellerie Restauration (recettes)", host: "www.lhotellerie-restauration.fr", maxPages: 50,
      page: (n) => (n === 1 ? "https://www.lhotellerie-restauration.fr/actualite/theme/recettes" : `https://www.lhotellerie-restauration.fr/actualite/theme/recettes?page=${n}`),
      motif: "^/actualite/[\\w-]+$" },
  ];
  const CHEF_INDEX_KEY = "zbc.chefIndex";
  const CHEF_SOURCES_OFF_KEY = "zbc.chefSourcesOff";
  const INDEX_MAX_AGE = 7 * 24 * 3600 * 1000;

  function readChefIndex() {
    try { return JSON.parse(localStorage.getItem(CHEF_INDEX_KEY) || "null") || { sites: {} }; } catch { return { sites: {} }; }
  }
  function writeChefIndex(idx) {
    try { localStorage.setItem(CHEF_INDEX_KEY, JSON.stringify(idx)); } catch { /* stockage plein : on garde l'index en mémoire */ }
  }
  function chefSourcesOff() {
    try { return JSON.parse(localStorage.getItem(CHEF_SOURCES_OFF_KEY) || "[]"); } catch { return []; }
  }
  function setChefSourceEnabled(id, on) {
    const off = new Set(chefSourcesOff());
    if (on) off.delete(id); else off.add(id);
    try { localStorage.setItem(CHEF_SOURCES_OFF_KEY, JSON.stringify([...off])); } catch { /* */ }
  }
  /** État de l'index, pour les Réglages. */
  // ── Sources de chefs ajoutées par l'utilisateur (Réglages) ──
  const CHEF_CUSTOM_KEY = "zbc.chefCustom";
  function customChefSources() {
    try { const v = JSON.parse(localStorage.getItem(CHEF_CUSTOM_KEY)); return Array.isArray(v) ? v : []; } catch { return []; }
  }
  function customToCatalog(c) {
    const page = (n) => {
      if (n === 1) return c.url;
      const u = new URL(c.url);
      if (c.paging === "query") { u.searchParams.set(c.param || "page", String(n)); return u.toString(); }
      u.pathname = u.pathname.replace(/\/?$/, `/page/${n}/`); // c.paging === "path"
      return u.toString();
    };
    return { id: c.id, name: c.name, host: c.host, maxPages: c.paging === "none" ? 1 : 40, page, motif: c.motif, custom: true };
  }
  const allChefCatalogs = () => [...CHEF_CATALOGS, ...customChefSources().map(customToCatalog)];

  /**
   * Analyse une page de liste de recettes choisie par l'utilisateur : trouve la forme de ses liens de
   * recettes (le groupe de liens le plus nombreux du même site) et la façon de passer à la page 2.
   */
  async function detectChefSource(input) {
    const url = parseTargetUrl(input);
    const page = await fetchPage(url);
    const base = new URL(page.finalUrl || url);
    const doc = new DOMParser().parseFromString(page.html, "text/html");
    const groups = new Map();
    let paging = "none", param = "page";
    doc.querySelectorAll("a[href]").forEach((a) => {
      let u; try { u = new URL(a.getAttribute("href"), base); } catch { return; }
      if (u.hostname !== base.hostname) return;
      const pm = /[?&]((?:p|pg|page|paged))=2(?:&|$)/i.exec(u.search);
      if (pm && paging === "none") { paging = "query"; param = pm[1]; }
      if (/\/page\/2\/?$/.test(u.pathname) && paging === "none") paging = "path";
      const m = /^(.*\/)([^/]+?)(\.html?)?(\/?)$/.exec(u.pathname);
      if (!m) return;
      const [, prefix, slug, ext = "", slash] = m;
      if (!slug.includes("-") || slug.length < 8 || prefix === "/" && !ext) return; // un titre de recette en « slug »
      const key = `${prefix}*${ext}`;
      u.search = ""; u.hash = "";
      const g = groups.get(key) || { prefix, ext, slash, items: new Map() };
      const t = normSpace(a.textContent).slice(0, 160);
      const prev = g.items.get(u.toString()) || { u: u.toString(), t: "", i: "" };
      if (!goodTitle(prev.t) && goodTitle(t)) prev.t = t;
      prev.i = prev.i || imageFromElement(a, base.toString());
      g.items.set(u.toString(), prev);
      groups.set(key, g);
    });
    const best = [...groups.values()].sort((a, b) => b.items.size - a.items.size)[0];
    if (!best || best.items.size < 4) throw new ExtractError("NO_LINKS", "Je ne trouve pas de liste de recettes sur cette page. Donnez l'adresse d'une page qui liste des recettes (catégorie, « toutes les recettes »…).");
    const esc = (x) => x.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
    const motif = `^${esc(best.prefix)}[\\w.%-]+${best.ext ? esc(best.ext) : "/?"}$`;
    const siteName = normSpace((doc.querySelector('meta[property="og:site_name"]') || {}).content || "")
      || base.hostname.replace(/^www\./, "");
    const items = [...best.items.values()];
    return { name: siteName.slice(0, 60), host: base.hostname, url: base.toString(), paging, param, motif, count: items.length,
      sample: items.slice(0, 3).map((x) => x.t || titleFromSlug(new URL(x.u).pathname)) };
  }
  function addChefSource(src) {
    const list = customChefSources();
    const id = `u-${Date.now().toString(36)}`;
    list.push({ id, name: src.name, host: src.host, url: src.url, paging: src.paging, param: src.param, motif: src.motif });
    localStorage.setItem(CHEF_CUSTOM_KEY, JSON.stringify(list));
    return id;
  }
  function removeChefSource(id) {
    localStorage.setItem(CHEF_CUSTOM_KEY, JSON.stringify(customChefSources().filter((c) => c.id !== id)));
    const idx = readChefIndex();
    delete idx.sites[id];
    writeChefIndex(idx);
  }

  function chefIndexStatus() {
    const idx = readChefIndex();
    const off = chefSourcesOff();
    return allChefCatalogs().map((c) => {
      const e = idx.sites[c.id];
      return { id: c.id, name: c.name, host: c.host, custom: !!c.custom, enabled: !off.includes(c.id), count: e ? e.items.length : 0, at: e ? e.at : 0, error: e ? e.error || "" : "" };
    });
  }

  let indexing = null; // indexation en cours (une seule à la fois)

  /** Liens de recettes d'une page de liste : via /liens (léger), sinon via /page (relais ancien). */
  let linksRouteMissing = false; // relais pas encore mis à jour : inutile de retenter /liens
  async function catalogPageLinks(cat, n, page = cat.page) {
    const url = page(n);
    try {
      if (linksRouteMissing) throw new ExtractError("NOT_FOUND", "");
      const res = await callWorker("/liens", { url, motif: cat.motif });
      return res.links || [];
    } catch (err) {
      if (err.code !== "NOT_FOUND") throw err;
      linksRouteMissing = true;
      // Relais pas encore mis à jour : on lit la page entière
      const page = await fetchPage(url);
      const doc = new DOMParser().parseFromString(page.html, "text/html");
      const re = new RegExp(cat.motif, "i");
      const out = new Map();
      doc.querySelectorAll("a[href]").forEach((a) => {
        let u; try { u = new URL(a.getAttribute("href"), url); } catch { return; }
        if (u.hostname !== cat.host || !re.test(u.pathname)) return;
        u.search = ""; u.hash = "";
        const k = u.toString();
        const prev = out.get(k) || { u: k, t: "", i: "" };
        let txt = normSpace(a.textContent).slice(0, 160);
        if (!goodTitle(txt)) { // « Lire plus » : on prend le titre de la carte qui contient le lien
          let box = a.parentElement;
          for (let k = 0; box && k < 4 && !box.querySelector("h1,h2,h3,h4"); k++) box = box.parentElement;
          const head = box && box.querySelector("h1,h2,h3,h4");
          if (head) txt = normSpace(head.textContent).slice(0, 160);
        }
        if (!goodTitle(prev.t) && goodTitle(txt)) prev.t = txt;
        prev.i = prev.i || imageFromElement(a, url);
        out.set(k, prev);
      });
      return [...out.values()];
    }
  }

  async function indexCatalog(cat, onProgress) {
    const items = new Map();
    const lists = cat.lists || [cat.page]; // une source peut avoir plusieurs listes (catégories)
    let firstError = null, pagesRead = 0;
    for (const page of lists) {
      let emptyStreak = 0;
      for (let n = 1; n <= cat.maxPages; n++) {
        let links;
        try { links = await catalogPageLinks(cat, n, page); pagesRead++; } catch (err) {
          if (n === 1) { firstError = firstError || err; }
          break; // fin de la pagination (404) ou liste indisponible : on garde ce qu'on a
        }
        if (n === 1 && !links.length) break;
        let added = 0;
        for (const l of links) {
          const t = goodTitle(l.t) ? l.t : "";
          if (!items.has(l.u)) { items.set(l.u, { u: l.u, t: t || titleFromSlug(new URL(l.u).pathname), i: l.i || "", slugTitle: !t }); added++; }
          else {
            const it = items.get(l.u);
            if (t && it.slugTitle) { it.t = t; delete it.slugTitle; } // un autre lien vers la même recette porte son vrai nom
            if (l.i && !it.i) it.i = l.i;
          }
        }
        onProgress(cat, pagesRead, items.size);
        emptyStreak = added ? 0 : emptyStreak + 1;
        if (emptyStreak >= 2) break; // plus rien de nouveau : dernière page atteinte
      }
    }
    if (!items.size) {
      throw firstError || new ExtractError("NO_LINKS", "Aucune recette trouvée sur sa page de liste (site protégé ou modifié). Mettez le relais à jour, puis réessayez.");
    }
    return [...items.values()];
  }

  /**
   * Met à jour l'index (sources activées). force = ignorer l'âge de l'index.
   * onProgress({ site, page, count, done, total }).
   */
  function refreshChefIndex({ force = false, only = null, onProgress = () => {} } = {}) {
    if (indexing) return indexing;
    indexing = (async () => {
      const idx = readChefIndex();
      const off = chefSourcesOff();
      const todo = only
        ? allChefCatalogs().filter((c) => c.id === only) // une seule source, à la demande (bouton de sa ligne)
        : allChefCatalogs().filter((c) => !off.includes(c.id) && (force || !idx.sites[c.id] || Date.now() - idx.sites[c.id].at > INDEX_MAX_AGE || idx.sites[c.id].error));
      let done = 0;
      // 2 sources à la fois : rapide sans surcharger le relais
      const queue = todo.slice();
      const worker = async () => {
        while (queue.length) {
          const cat = queue.shift();
          try {
            const items = await indexCatalog(cat, (c, page, count) => onProgress({ site: c.name, page, count, done, total: todo.length }));
            idx.sites[cat.id] = { at: Date.now(), items };
          } catch (err) {
            if (["NO_RELAY", "OFFLINE", "RELAY_UNREACHABLE", "FORBIDDEN_ORIGIN"].includes(err.code)) throw err;
            idx.sites[cat.id] = { at: Date.now(), items: (idx.sites[cat.id] && idx.sites[cat.id].items) || [], error: err.message };
          }
          done++;
          writeChefIndex(idx);
          onProgress({ site: cat.name, done, total: todo.length });
        }
      };
      await Promise.all([worker(), worker()]);
      return chefIndexStatus();
    })();
    indexing.finally(() => { indexing = null; });
    return indexing;
  }
  const chefIndexStale = () => {
    const idx = readChefIndex(); const off = chefSourcesOff();
    return allChefCatalogs().some((c) => !off.includes(c.id) && (!idx.sites[c.id] || Date.now() - idx.sites[c.id].at > INDEX_MAX_AGE));
  };

  // ── Photos des recettes : cache local + aperçus groupés par le relais ──
  const IMG_CACHE_KEY = "zbc.imgCache";
  const IMG_CACHE_MAX = 1500;
  let imgCache = null;
  const readImgCache = () => {
    if (!imgCache) { try { imgCache = JSON.parse(localStorage.getItem(IMG_CACHE_KEY) || "{}") || {}; } catch { imgCache = {}; } }
    return imgCache;
  };
  let imgSaveTimer = 0;
  function saveImgCache() {
    clearTimeout(imgSaveTimer);
    imgSaveTimer = setTimeout(() => {
      const keys = Object.keys(imgCache);
      if (keys.length > IMG_CACHE_MAX) keys.slice(0, keys.length - IMG_CACHE_MAX).forEach((k) => delete imgCache[k]);
      try { localStorage.setItem(IMG_CACHE_KEY, JSON.stringify(imgCache)); } catch { /* stockage plein */ }
    }, 300);
  }
  const cachedImage = (url) => readImgCache()[url] || "";
  /** Mémorise la photo d'une recette (cache + index des chefs) pour l'afficher tout de suite la prochaine fois. */
  function rememberImage(url, img) {
    if (!url || !img || !/^https?:\/\//i.test(img)) return;
    const c = readImgCache();
    if (c[url] === img) return;
    delete c[url]; c[url] = img; // plus récent en dernier
    saveImgCache();
  }
  let apercusMissing = false; // relais pas encore mis à jour : on attend l'analyse des pages
  /** Photos principales de plusieurs recettes, en un seul appel au relais : { url: photo } */
  async function previewImages(urls) {
    const all = [...new Set(urls)].filter(Boolean).slice(0, 12);
    // sites qui refusent le relais : photo lue sur la page par le téléphone (6 au plus, 2 à la fois)
    const hostOf = (u) => { try { return new URL(u).hostname; } catch { return ""; } };
    const viaPhone = canPhoneFetch() ? all.filter((u) => phoneHosts().includes(hostOf(u))).slice(0, 6) : [];
    const list = all.filter((u) => !viaPhone.includes(u));
    const phone = Promise.all(viaPhone.map((u) => phoneFetch(u).then((page) => {
      const m = page.html.match(/<meta[^>]+(?:property|name)=["']og:image(?::secure_url)?["'][^>]*content=["']([^"']+)["']/i)
        || page.html.match(/<meta[^>]+content=["']([^"']+)["'][^>]*(?:property|name)=["']og:image["']/i);
      const img = m ? new URL(m[1].replace(/&amp;/g, "&"), page.finalUrl || u).toString() : "";
      if (img) rememberImage(u, img);
      return [u, img];
    }).catch(() => [u, ""])));
    let images = {};
    if (list.length && !apercusMissing) {
      try {
        images = (await callWorker("/apercus", { urls: list })).images || {};
        Object.entries(images).forEach(([u, img]) => rememberImage(u, img));
      } catch (err) {
        if (err.code === "NOT_FOUND") apercusMissing = true;
      }
    }
    for (const [u, img] of await phone) if (img) images[u] = img;
    return images;
  }

  /** Recettes de chefs de l'index qui correspondent à la recherche. */
  /** Nombre de recettes de chefs indexées (sources activées). */
  function chefIndexCount() {
    const idx = readChefIndex(); const off = chefSourcesOff();
    return allChefCatalogs().filter((c) => !off.includes(c.id) && idx.sites[c.id]).reduce((n, c) => n + idx.sites[c.id].items.length, 0);
  }
  /** Toutes les recettes de chefs indexées, pour les parcourir : [{ url, title, image, site, sourceId }] */
  function chefIndexItems() {
    const idx = readChefIndex(); const off = chefSourcesOff();
    return allChefCatalogs().filter((c) => !off.includes(c.id) && idx.sites[c.id]).flatMap((c) =>
      idx.sites[c.id].items.map((it) => ({ url: it.u, title: indexTitle(it), image: it.i || cachedImage(it.u) || undefined, site: c.name, sourceId: c.id, chefSite: true })));
  }

  function searchChefIndex(words, perSource = 4) {
    const idx = readChefIndex();
    const off = chefSourcesOff();
    return allChefCatalogs().filter((c) => !off.includes(c.id) && idx.sites[c.id]).map((c) =>
      idx.sites[c.id].items
        .filter((it) => matchesQuery(`${it.t} ${new URL(it.u).pathname}`, words))
        .slice(0, perSource)
        .map((it) => ({ url: it.u, title: indexTitle(it), image: it.i || cachedImage(it.u) || undefined, site: c.name, chefSite: true })));
  }

  /**
   * Cherche sur tous les sites en parallèle. onSite(nom, nombre, erreur) informe de l'avancement.
   * Résultats entrelacés (1er de chaque site, puis 2e…) pour varier les sources.
   */
  async function searchRecipes(q, onSite = () => {}) {
    const query = normSpace(q);
    if (query.length < 2) throw new ExtractError("INVALID_QUERY", "Tapez au moins 2 lettres.");
    const words = queryWords(query);
    const sites = activeSites();
    const onlyIndex = !sites.length; // aucun site de recherche : on cherche seulement dans l'index des chefs
    if (onlyIndex && !chefIndexCount()) {
      throw new ExtractError("NO_SITES", "Aucun site de recherche activé et aucune recette de chef indexée : choisissez des sites dans les Réglages.");
    }
    const perSite = await Promise.all(sites.map(async (site) => {
      const { links, error, via } = await searchOneSite(site, query, words);
      onSite(site.name, links.length, error, via);
      return links;
    }));
    // Recettes de chefs de l'index (instantané, sans réseau)
    const fromIndex = searchChefIndex(words, onlyIndex ? MAX_RESULTS : 4);
    fromIndex.forEach((list) => { if (list.length) onSite(`${list[0].site} (index)`, list.length, null); });
    const lists = perSite.concat(fromIndex);
    const results = [];
    const seen = new Set();
    for (let i = 0; i < (onlyIndex ? MAX_RESULTS : 4) && results.length < MAX_RESULTS; i++) {
      for (const list of lists) {
        const r = list[i];
        if (r && !seen.has(r.url) && results.length < MAX_RESULTS) {
          seen.add(r.url);
          if (r.image) rememberImage(r.url, r.image); else r.image = cachedImage(r.url) || undefined;
          results.push(r);
        }
      }
    }
    return results;
  }

  /** Teste un site (Réglages) : nombre de recettes trouvées pour une recherche d'essai. */
  async function testSearchSite(raw, q = "gâteau au chocolat") {
    const site = compileSite(raw);
    const { links, error } = await searchOneSite(site, q, queryWords(q));
    return { count: links.length, error, sample: links[0] ? links[0].title : "" };
  }

  /** Texte → voix (Gemini via le relais) : { audio (base64), mimeType } */
  async function synthesize(text) {
    return callWorker("/voix", { text });
  }

  /** Récupère et analyse une page SANS IA (pour les fiches de résultats). */
  async function analyzeUrl(url) {
    const page = await fetchPage(url);
    const finalUrl = page.finalUrl || url;
    const { recipe, complete } = extractFromHtml(page.html, finalUrl);
    return { recipe, complete, finalUrl };
  }

  /** Vérifie une clé Gemini personnelle via le relais (rien n'est généré). */
  async function checkUserAiKey(key) { return callWorker("/cle", {}, { userKey: String(key || "").trim() }); }

  window.ZBC = {
    CONFIG, WORKER_URL_KEY, getWorkerUrl, callWorker, ExtractError, APP, USER_AI_KEY, USER_AI_CONSENT, userAiKey, checkUserAiKey, SHARED_AI, SHARED_AI_OFF, sharedAi,
    analysisModes, analysisMode, setAnalysisMode, analysisPref, appleRecipeFrom, aiToRecipe, splitSteps, localPairing,
    get LOCAL_PAIRING() { return localPairingReady(); },
    geminiPairing,
    get APPLE_AI() { return appleAvailable(); },
    get APPLE_AI_STATUS() { return appleStatus; },
    refreshAppleAI() { try { window.webkit?.messageHandlers?.letuscook?.postMessage({ type: "apple-ai-status" }); } catch { /* */ } },
    get NO_AI() { return noAI(); },
    callRelay: (path, body) => callWorker(path, body),
    extractRecipe, youtubeId, readVideoDescription, extractFromHtml, parseTargetUrl, searchRecipes, readPhotos, readingOrder, recipeFromText, photosToRecipeAI, textToRecipeAI, analyzeUrl, previewImages, rememberImage, cachedImage, synthesize, refreshChefIndex, chefIndexStatus, chefIndexStale, setChefSourceEnabled, CHEF_CATALOGS, detectChefSource, addChefSource, removeChefSource, chefIndexItems, chefIndexCount, matchesQuery, queryWords, getSearchSites, saveSearchSites, resetSearchSites, rememberRemovedSite, normalizeHost, testSearchSite, DEFAULT_SEARCH_SITES,
    parseIngredient, formatIngredient, formatQuantity, parseDuration, parseServings,
  };
})();
