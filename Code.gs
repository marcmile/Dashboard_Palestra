/**
 * ============================================================================
 * DASHBOARD ECONOMICO-FINANZIARIA PALESTRA — BACKEND GOOGLE APPS SCRIPT (v4)
 * ============================================================================
 * Include:
 * - Classificazione commerciale a 4 categorie:
 *   1) Monocorso
 *   2) Omnia
 *   3) Pacchetti Ingressi (10 / 20 ingressi)
 *   4) Altro
 * - Payload `csv.comm` per la sezione Commerciale (bande mensili per categoria
 *   e serie storica degli abbonamenti più venduti).
 * - Compatibilità completa con fogli Google esistenti (+ opzione `omitCsv`).
 * Nota: in Apps Script -> Impostazioni progetto verificare fuso "Europe/Rome".
 */

const DASH_CONFIG = {
  TIMEZONE: 'Europe/Rome',
  CSV_CACHE_BASE: 'gym_csv_v4',
  CSV_CACHE_TTL_SEC: 21600,
  CACHE_CHUNK_CHARS: 40000,
  MAX_FUTURE_AUDIT_ITEMS: 20,
  MAX_BEYOND_2027_ITEMS: 50,
  MAX_COMM_ABB_HIST: 200,
  MAX_COMM_YEAR: 2030,
  DEFAULT_TAX_RATE: 0.24,
  DEFAULT_GROWTH_RATE: 0.10,
  DEFAULT_MIN_CASH_ALERT: 5000,
  DEFAULT_STARTING_CASH: 0,
  SEASONALITY_YEARS: [2022, 2023, 2024, 2025],
  RECURRING_START_YEAR: 2026,
  FLOW_START_YEAR: 2025,
  DEFAULT_TARGET_YEAR: 2027
};

const SHEET_ALIASES = {
  IMPORT_CSV: ['Import CSV', 'Import_CSV'],
  MOVIMENTI: ['Movimenti Cassa', 'Movimenti_Cassa'],
  RICORRENTI: ['Costi Ricorrenti', 'Costi_Ricorrenti'],
  PROGETTI: ['Progetti'],
  KPI: ['Dashboard KPI', 'Dashboard_KPI'],
  BUDGET: ['Budget 2027', 'Budget_2027'],
  FLUSSO: ['Flusso Cassa CE', 'Flusso_Cassa_CE', 'Flusso Cassa & CE'],
  STAGIONALITA: ['Matrice Stagionalità', 'Matrice Stagionalita', 'Matrice_Stagionalita'],
  RICAVI_STORICI: ['Ricavi Storici CSV', 'Ricavi_Storici_CSV']
};

const MESI_IT = ['Gennaio','Febbraio','Marzo','Aprile','Maggio','Giugno','Luglio','Agosto','Settembre','Ottobre','Novembre','Dicembre'];
const MESI_BREVE_IT = ['Gen','Feb','Mar','Apr','Mag','Giu','Lug','Ago','Set','Ott','Nov','Dic'];

// Ordine ufficiale delle 4 categorie commerciali
const CATEGORIE_ABB_ORDER = ['Monocorso', 'Omnia', 'Pacchetti Ingressi', 'Altro'];

/**
 * Regole di classificazione abbonamenti (facilmente personalizzabili).
 * Ordine di valutazione in classifyAbbonamento_:
 * 1. ALTRO_PRIORITY_REGEX  -> esclude PT/Personal, drop-in, prove, gift, ecc.
 * 2. PACK_10_20_REGEX      -> pacchetti / carnet / ingressi da 10 o 20
 * 3. OMNIA_REGEX           -> tutte le tipologie Omnia (2x, 3x, 4x, Open, ecc.)
 * 4. ALTRO_OTHER_PACK_REGEX -> altri pacchetti ingressi non 10/20 o ingressi singoli
 * 5. MONOCORSO_REGEX       -> tutti gli abbonamenti monocorso
 * 6. Fallback              -> 'Altro'
 */
const CLASSIFICATION_RULES = {
  ALTRO_PRIORITY_REGEX: /(?:^|[^a-z0-9])(?:pt|personal(?:\s*train\w*)?|drop[\s-]?in|voucher|gift|buon[oi]|prov[ae]|trial|omaggi\w*|staff|workshop|seminar\w*|clinic|open\s*day)(?![a-z0-9])/i,
  PACK_10_20_REGEX: /(?:(?:^|[^a-z0-9])(?:x\s*)?(?:10|20)\s*(?:x|[-–_:\/])?\s*(?:ingress[io]|entrat[ea]|ingr?\.?)(?![a-z0-9])|(?:^|[^a-z0-9])(?:ingress[io]|entrat[ea]|ingr?\.?)\s*(?:da\s*|x\s*|[-–_:\/]\s*)?(?:10|20)(?![0-9])|(?:^|[^a-z0-9])(?:pacchett[oi]|carnet|pack)\s*(?:da\s*|x\s*|[-–_:\/]\s*)?(?:10|20)(?![0-9])(?!\s*(?:min|sec|gg|giorn|settiman|mes|%|€)))/i,
  OMNIA_REGEX: /(?:^|[^a-z0-9])omnia/i,
  ALTRO_OTHER_PACK_REGEX: /(?:^|[^a-z0-9])(?:ingress[io]|entrat[ea]|ingr\.?|lezione\s*singola|singol[oa]\s*ingress\w*)(?![a-z0-9])/i,
  MONOCORSO_REGEX: /(?:cross\s*fit|functional(?:\s*fitness|\s*training)?|aerobic(?:\s*capacity)?|mobility|\bcore\b|calisthenics|\bcali\b|gymnastics|ginnastica|weight\s*lifting|power\s*lifting|olympic|olimpic|\boly\b|pesistica|hyrox|endurance|\bengine\b|stamina|conditioning|metcon|\bhiit\b|kettlebell|barbell|strongman|strength|hypertrophy|ipertrofia|stretching|postural[ea]|flexibility|\byoga\b|pilates|\bwod\b|sweat|run\s*club|running|cardio|mono\s*corso|1\s*corso|singol[oa]\s*corso)/i
};

const DAYS_IN_MONTH = [0,31,28,31,30,31,30,31,31,30,31,30,31];
const STD_CSV_HEADERS = [
  'NOME','COGNOME','SESSO','EMAIL','TELEFONO','PREFISSO','CELLULARE','RAGIONE SOCIALE',
  'ABBONAMENTO','DAL','AL','STATO','ESAURITO','RESTANTI','FUTURE','TERMINATO','STAFF','VALORE'
];

let _SS_CACHE = null;
let _SHEETS_MAP_CACHE = null;
let _NORM_CACHE = {};
let _NORM_CACHE_SIZE = 0;

/* ============================================================================
 * 1. ENTRY POINT WEB APP & MENU GOOGLE SHEETS
 * ============================================================================ */

function doGet() {
  return HtmlService.createTemplateFromFile('Index').evaluate()
    .setTitle('Dashboard Economico-Finanziaria Palestra')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function onOpen() {
  SpreadsheetApp.getUi().createMenu('📊 Dashboard Palestra')
    .addItem('Ricalcola tutti i fogli riepilogo', 'syncAllSummarySheets')
    .addItem('Verifica classificazione 4 categorie (log)', 'verificaCategorieAltro')
    .addItem('Svuota cache dashboard (incluso CSV)', 'clearAllCaches')
    .addSeparator()
    .addItem('Apri link Web App (istruzioni)', 'showWebAppHelp_')
    .addToUi();
}

function onEdit(e) {
  try {
    if (e && e.range && normalizeKey_(e.range.getSheet().getName()) === 'importcsv') clearCsvCache_();
  } catch (err) {}
}

function autorizzaERicalcola() {
  return syncAllSummarySheets(DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
}

function showWebAppHelp_() {
  const url = ScriptApp.getService().getUrl();
  const msg = url
    ? 'URL Web App attiva:\n' + url
    : 'Web App non distribuita. Vai su Estensioni → Apps Script → Distribuisci → Nuova distribuzione → App web.';
  SpreadsheetApp.getUi().alert('Dashboard Palestra', msg, SpreadsheetApp.getUi().ButtonSet.OK);
}

/**
 * Helper diagnostico: mostra quante righe/nomi ricadono nelle 4 categorie
 * ed elenca i principali abbonamenti finiti in "Altro" per affinare le regole.
 */
function verificaCategorieAltro() {
  const res = getCsvSummaryCached_(true).summary;
  const counts = { 'Monocorso': 0, 'Omnia': 0, 'Pacchetti Ingressi': 0, 'Altro': 0 };
  const altri = [];
  (res.comm.abbHist || []).forEach(function(a) {
    counts[a.cat] = (counts[a.cat] || 0) + a.totCnt;
    if (a.cat === 'Altro') altri.push(a.nome + ' (' + a.totCnt + ')');
  });
  const lines = [
    'Distribuzione sui principali ' + res.comm.abbHist.length + ' nomi (su ' + res.comm.abbTotalUnique + ' unici):',
    '• Monocorso: ' + counts['Monocorso'],
    '• Omnia: ' + counts['Omnia'],
    '• Pacchetti Ingressi: ' + counts['Pacchetti Ingressi'],
    '• Altro: ' + counts['Altro'],
    '',
    'Top nomi in "Altro" (primi 25):',
    altri.slice(0, 25).join('\n') || '(nessuno)'
  ];
  const text = lines.join('\n');
  Logger.log(text);
  try {
    SpreadsheetApp.getUi().alert('Verifica 4 Categorie Commerciali', text, SpreadsheetApp.getUi().ButtonSet.OK);
  } catch (e) {}
  return { counts: counts, topAltro: altri.slice(0, 50) };
}

/* ============================================================================
 * 2. UTILITY, CACHE, DATE PURE JS & PARSING
 * ============================================================================ */

function zero12_() { return [0,0,0,0,0,0,0,0,0,0,0,0]; }
function sumArr_(arr) { let s = 0; for (let i = 0; i < arr.length; i++) s += arr[i] || 0; return s; }
function round2_(n) { return Math.round((Number(n) || 0) * 100) / 100; }
function round4_(n) { return Math.round((Number(n) || 0) * 10000) / 10000; }
function clamp_(n, lo, hi) { return Math.max(lo, Math.min(hi, n)); }
function daysInMonth_(y, m) { return m === 2 && (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0)) ? 29 : (DAYS_IN_MONTH[m] || 30); }
function formatIsoYMD_(y, m, d) { return y + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d); }

function normalizeKey_(str) {
  if (str === null || str === undefined || str === '') return '';
  const raw = typeof str === 'string' ? str : String(str);
  if (_NORM_CACHE[raw] !== undefined) return _NORM_CACHE[raw];
  const norm = raw.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]/g, '');
  if (_NORM_CACHE_SIZE < 4000) { _NORM_CACHE[raw] = norm; _NORM_CACHE_SIZE++; }
  return norm;
}

function getSpreadsheet_() { return _SS_CACHE || (_SS_CACHE = SpreadsheetApp.getActiveSpreadsheet()); }

function getSheetFlex_(aliasKey, createIfMissing) {
  const ss = getSpreadsheet_();
  if (!_SHEETS_MAP_CACHE) {
    _SHEETS_MAP_CACHE = {};
    ss.getSheets().forEach(function(sh) { _SHEETS_MAP_CACHE[normalizeKey_(sh.getName())] = sh; });
  }
  const aliases = SHEET_ALIASES[aliasKey] || [aliasKey];
  for (let i = 0; i < aliases.length; i++) {
    const found = _SHEETS_MAP_CACHE[normalizeKey_(aliases[i])];
    if (found) return found;
  }
  if (!createIfMissing) return null;
  const sh = ss.insertSheet(aliases[0]);
  _SHEETS_MAP_CACHE[normalizeKey_(aliases[0])] = sh;
  return sh;
}

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try { return fn(); } finally { lock.releaseLock(); }
}

function clearCsvCache_() {
  try {
    const cache = CacheService.getScriptCache();
    const metaCount = parseInt(cache.get(DASH_CONFIG.CSV_CACHE_BASE + '_meta'), 10) || 0;
    const keys = [DASH_CONFIG.CSV_CACHE_BASE + '_meta'];
    for (let i = 0; i < Math.max(metaCount, 80); i++) keys.push(DASH_CONFIG.CSV_CACHE_BASE + '_' + i);
    cache.removeAll(keys);
  } catch (e) {}
  return { ok: true };
}

function clearDashboardCache() { return { ok: true }; } // retrocompatibilità
function clearAllCaches() { clearCsvCache_(); return { ok: true }; }

function putChunkedCache_(cache, baseKey, obj, ttlSec) {
  const str = JSON.stringify(obj);
  const size = DASH_CONFIG.CACHE_CHUNK_CHARS;
  const n = Math.ceil(str.length / size);
  if (n > 80) return false;
  const entries = {};
  for (let i = 0; i < n; i++) entries[baseKey + '_' + i] = str.slice(i * size, (i + 1) * size);
  entries[baseKey + '_meta'] = String(n);
  cache.putAll(entries, ttlSec);
  return true;
}

function getChunkedCache_(cache, baseKey) {
  const n = parseInt(cache.get(baseKey + '_meta'), 10);
  if (!n || n < 1) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(baseKey + '_' + i);
  const parts = cache.getAll(keys);
  let out = '';
  for (let i = 0; i < n; i++) {
    if (parts[keys[i]] === undefined || parts[keys[i]] === null) return null;
    out += parts[keys[i]];
  }
  return JSON.parse(out);
}

/** Algoritmo esatto di Howard Hinnant: data gregoriana -> intero giorni (O(1), immune a DST). */
function daysFromCivil_(y, m, d) {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = m > 2 ? m - 3 : m + 9;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + Math.floor((153 * mp + 2) / 5) + d - 1;
  return era * 146097 + doe - 719468;
}

function makeDateParts_(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y <= 1900 || y >= 2200 || m < 1 || m > 12 || d < 1 || d > daysInMonth_(y, m)) return null;
  return { y: y, m: m, d: d, dayNum: daysFromCivil_(y, m, d), iso: formatIsoYMD_(y, m, d) };
}

function getTodayRomeParts_() {
  const iso = Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'yyyy-MM-dd');
  return { y: +iso.slice(0, 4), m: +iso.slice(5, 7), d: +iso.slice(8, 10), dayNum: daysFromCivil_(+iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10)), iso: iso };
}

function parseDateParts_(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (raw instanceof Date) {
    return (isNaN(raw.getTime()) || raw.getFullYear() <= 1900) ? null : makeDateParts_(raw.getFullYear(), raw.getMonth() + 1, raw.getDate());
  }
  if (typeof raw === 'object') return null;
  const s = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (!s || /^\d{1,6}$/.test(s)) return null;
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) {
      const iso = Utilities.formatDate(dt, DASH_CONFIG.TIMEZONE, 'yyyy-MM-dd');
      return makeDateParts_(+iso.slice(0, 4), +iso.slice(5, 7), +iso.slice(8, 10));
    }
  }
  let m = s.match(/^(\d{4})[-\/.](\d{1,2})[-\/.](\d{1,2})/);
  if (m) return makeDateParts_(+m[1], +m[2], +m[3]);
  m = s.match(/^(\d{1,2})[-\/.](\d{1,2})[-\/.](\d{4})/);
  if (m) return makeDateParts_(+m[3], +m[2], +m[1]);
  const parsed = new Date(s);
  return (!isNaN(parsed.getTime()) && parsed.getFullYear() > 1900)
    ? makeDateParts_(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate()) : null;
}

function recoverCorruptedDuration_(raw) {
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    const deltaDays = daysFromCivil_(raw.getFullYear(), raw.getMonth() + 1, raw.getDate()) - daysFromCivil_(1899, 12, 30);
    const totalMins = (deltaDays * 24 + raw.getHours()) * 60 + raw.getMinutes() + Math.round(raw.getSeconds() / 60);
    return totalMins < 0 ? 0 : round2_(Math.floor(totalMins / 60) + (totalMins % 60) / 100);
  }
  const s = String(raw || '').trim();
  const mIso = s.match(/^PT(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (mIso && (mIso[1] || mIso[2])) return round2_((parseInt(mIso[1], 10) || 0) + (parseInt(mIso[2], 10) || 0) / 100);
  const mCol = s.match(/^(\d{1,4}):(\d{2})(?::(\d{2}))?$/);
  return mCol ? round2_((parseInt(mCol[1], 10) || 0) + (parseInt(mCol[2], 10) || 0) / 100) : 0;
}

function parseSmartNumber_(raw, isPercent) {
  if (raw === null || raw === undefined || raw === '') return { val: 0, isCorruptedDuration: false };
  if (typeof raw === 'number') return { val: isNaN(raw) ? 0 : raw, isCorruptedDuration: false };
  if (raw instanceof Date) return { val: NaN, isCorruptedDuration: raw.getFullYear() <= 1900 };
  if (typeof raw === 'object') return { val: 0, isCorruptedDuration: false };
  const s = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (!s) return { val: 0, isCorruptedDuration: false };
  if (/^PT(?:\d+H|\d+M)/i.test(s) || /^\d{1,4}:\d{2}(:\d{2})?$/.test(s)) return { val: NaN, isCorruptedDuration: true };
  let clean = s.replace(/€|\s|%/g, '');
  if (clean.indexOf(',') !== -1 && clean.indexOf('.') !== -1) {
    clean = clean.lastIndexOf(',') > clean.lastIndexOf('.') ? clean.replace(/\./g, '').replace(',', '.') : clean.replace(/,/g, '');
  } else if (clean.indexOf(',') !== -1) {
    clean = clean.replace(',', '.');
  }
  const n = parseFloat(clean);
  if (isNaN(n)) return { val: 0, isCorruptedDuration: false };
  return { val: (isPercent && (s.indexOf('%') !== -1 || Math.abs(n) > 1)) ? n / 100 : n, isCorruptedDuration: false };
}

function parseNumber_(raw) {
  if (typeof raw === 'number') return isNaN(raw) ? 0 : raw;
  const r = parseSmartNumber_(raw, false);
  return isNaN(r.val) ? 0 : r.val;
}

function parseCsvValue_(raw, onCorrupted) {
  if (typeof raw === 'number') return isNaN(raw) ? 0 : raw;
  const r = parseSmartNumber_(raw, false);
  if (r.isCorruptedDuration) { if (onCorrupted) onCorrupted(); return recoverCorruptedDuration_(raw); }
  return isNaN(r.val) ? 0 : r.val;
}

function parsePercent_(raw, fallback, minVal, maxVal, isAlreadyRatio) {
  let val = fallback;
  if (raw !== null && raw !== undefined && raw !== '') {
    if (typeof raw === 'number') {
      if (!isNaN(raw)) val = (!isAlreadyRatio && Math.abs(raw) > 1) ? raw / 100 : raw;
    } else {
      const r = parseSmartNumber_(raw, !isAlreadyRatio);
      if (!isNaN(r.val)) val = r.val;
    }
  }
  if (minVal !== undefined && val < minVal) val = minVal;
  if (maxVal !== undefined && val > maxVal) val = maxVal;
  return val;
}

/** Ripartisce esattamente `targetUnits` secondo `weights` (metodo dei resti più grandi). */
function distributeExact_(weights, targetUnits, divisor) {
  const scaled = weights.map(function(w) { return (Number(w) || 0) * targetUnits; });
  const floors = scaled.map(Math.floor);
  const rem = targetUnits - sumArr_(floors);
  if (rem !== 0) {
    const sign = rem > 0 ? 1 : -1;
    const order = scaled.map(function(v, i) { return { i: i, frac: v - floors[i] }; })
      .sort(function(a, b) { return sign > 0 ? b.frac - a.frac : a.frac - b.frac; });
    for (let k = 0; k < Math.abs(rem); k++) floors[order[k % order.length].i] += sign;
  }
  return floors.map(function(x) { return x / divisor; });
}

function isTruthyFlag_(raw) {
  if (raw === true || raw === 1) return true;
  if (!raw && raw !== 0) return false;
  const s = normalizeKey_(raw);
  return s === 'si' || s === 'yes' || s === 'true' || s === '1' || s === 'attivo' || s === 'x';
}

/**
 * Classifica l'abbonamento in una delle 4 categorie commerciali:
 * 'Monocorso' | 'Omnia' | 'Pacchetti Ingressi' | 'Altro'
 */
function classifyAbbonamento_(nome) {
  const s = String(nome || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  if (!s) return 'Altro';
  if (CLASSIFICATION_RULES.ALTRO_PRIORITY_REGEX.test(s)) return 'Altro';
  if (CLASSIFICATION_RULES.PACK_10_20_REGEX.test(s)) return 'Pacchetti Ingressi';
  if (CLASSIFICATION_RULES.OMNIA_REGEX.test(s)) return 'Omnia';
  if (CLASSIFICATION_RULES.ALTRO_OTHER_PACK_REGEX.test(s)) return 'Altro';
  if (CLASSIFICATION_RULES.MONOCORSO_REGEX.test(s)) return 'Monocorso';
  return 'Altro';
}

function classifyMovementType_(raw) {
  const k = normalizeKey_(raw);
  return (k.indexOf('usc') !== -1 || k.indexOf('spes') !== -1 || k.indexOf('cost') !== -1 || k === 'u') ? 'Uscita' : 'Entrata';
}

function compareMovementsDesc_(a, b) {
  return a.data !== b.data ? (a.data < b.data ? 1 : -1) : ((Number(b.id) || 0) - (Number(a.id) || 0));
}

function computeProjectOutcome_(saldoReale, saldoPrev) {
  if (saldoReale > 0.005) return saldoReale >= (saldoPrev - 0.005) ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)';
  if (saldoReale < -0.005) return 'Negativo / Deficit';
  return saldoPrev > 0.005 ? 'In Corso (Sotto Budget)' : 'In Pareggio';
}

function makeCsvRowKey_(nome, cognome, email, abb, d0Iso, d1Iso, val) {
  return nome.toLowerCase() + '|' + cognome.toLowerCase() + '|' + email.toLowerCase() + '|' +
    abb.toLowerCase() + '|' + d0Iso + '|' + d1Iso + '|' + round2_(val);
}

function findCol_(headers, candidates, fallbackIdx) {
  for (let i = 0; i < candidates.length; i++) {
    const pos = headers.indexOf(normalizeKey_(candidates[i]));
    if (pos !== -1) return pos;
  }
  return fallbackIdx;
}

/* ============================================================================
 * 3. LETTURA E PARSING DEI FOGLI DATABASE
 * ============================================================================ */

function readConfigParams_() {
  const params = {
    cassaIniziale: DASH_CONFIG.DEFAULT_STARTING_CASH,
    crescitaBudgetPct: DASH_CONFIG.DEFAULT_GROWTH_RATE,
    aliquotaFiscalePct: DASH_CONFIG.DEFAULT_TAX_RATE,
    sogliaCassaMinima: DASH_CONFIG.DEFAULT_MIN_CASH_ALERT
  };
  const sh = getSheetFlex_('KPI', false);
  if (!sh || sh.getLastRow() < 1) return params;
  const rng = sh.getRange(1, 1, Math.min(sh.getLastRow(), 20), 2);
  const vals = rng.getValues();
  const disp = rng.getDisplayValues();
  for (let i = 0; i < vals.length; i++) {
    const label = normalizeKey_(vals[i][0]);
    const isPctCell = String(disp[i][1] || '').indexOf('%') !== -1;
    if (label.indexOf('cassainiziale') !== -1) params.cassaIniziale = round2_(parseNumber_(vals[i][1]));
    else if (label.indexOf('crescitaricavibudget') !== -1) params.crescitaBudgetPct = parsePercent_(vals[i][1], DASH_CONFIG.DEFAULT_GROWTH_RATE, -0.99, 10, isPctCell);
    else if (label.indexOf('aliquotafiscale') !== -1) params.aliquotaFiscalePct = parsePercent_(vals[i][1], DASH_CONFIG.DEFAULT_TAX_RATE, 0, 1, isPctCell);
    else if (label.indexOf('sogliaalertcassa') !== -1) params.sogliaCassaMinima = round2_(parseNumber_(vals[i][1]));
  }
  return params;
}

function computeRecurringMonthlySchedule_(importo, frequenza, meseInizio, attivo) {
  const months = zero12_();
  if (!attivo || !importo) return months;
  const amt = round2_(Number(importo) || 0);
  const start = clamp_(parseInt(meseInizio, 10) || 1, 1, 12);
  const f = normalizeKey_(frequenza);
  const step = f.indexOf('bimes') !== -1 ? 2 : f.indexOf('trimes') !== -1 ? 3 : f.indexOf('semes') !== -1 ? 6
    : (f.indexOf('ann') !== -1 || f.indexOf('unatantum') !== -1 || f.indexOf('spot') !== -1) ? 12 : 1;
  for (let m = start; m <= 12; m += step) months[m - 1] = amt;
  return months;
}

function maxNumericId_(data) {
  let maxId = 0;
  for (let i = 0; i < data.length; i++) {
    const rid = parseInt(String(data[i][0] || '').trim(), 10);
    if (isFinite(rid) && rid > maxId) maxId = rid;
  }
  return maxId;
}

function parseRecurringRows_(data) {
  const list = [];
  let nextId = maxNumericId_(data) + 1;
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const voce = String(r[1] || '').trim();
    if (!r[0] && !voce) continue;
    const attivo = isTruthyFlag_(r[8]);
    const importo = parseNumber_(r[4]);
    const freq = String(r[5] || 'Mensile').trim() || 'Mensile';
    const meseInizio = clamp_(parseInt(r[6], 10) || 1, 1, 12);
    const schedule = computeRecurringMonthlySchedule_(importo, freq, meseInizio, attivo);
    const annuo = round2_(sumArr_(schedule));
    const parsedId = (r[0] !== '' && r[0] !== null && isFinite(Number(r[0])) && Number(r[0]) > 0) ? Number(r[0]) : nextId++;
    list.push({
      rowIndex: i + 3, id: parsedId, voce: voce, categoria: String(r[2] || 'Altro').trim(),
      fornitore: String(r[3] || '').trim(), importo: round2_(importo), frequenza: freq,
      meseInizio: meseInizio, giornoAddebito: clamp_(parseInt(r[7], 10) || 1, 1, 31),
      attivo: attivo, equivMensile: round2_(annuo / 12), impattoAnnuo: annuo,
      note: String(r[11] || '').trim(), mesi: schedule
    });
  }
  return list;
}

function parseMovementRows_(data) {
  const list = [];
  let nextId = maxNumericId_(data) + 1;
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    if (!r[0] && !r[1] && !r[6] && !r[9]) continue;
    const dp = parseDateParts_(r[1]);
    const parsedId = (r[0] !== '' && r[0] !== null && isFinite(Number(r[0])) && Number(r[0]) > 0) ? Number(r[0]) : nextId++;
    list.push({
      rowIndex: i + 2, id: parsedId, data: dp ? dp.iso : String(r[1] || ''),
      anno: dp ? dp.y : (parseInt(r[2], 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR),
      mese: dp ? dp.m : clamp_(parseInt(r[3], 10) || 1, 1, 12),
      tipo: classifyMovementType_(r[4]), categoria: String(r[5] || '').trim(),
      descrizione: String(r[6] || '').trim(), controparte: String(r[7] || '').trim(),
      idProgetto: r[8] !== '' && r[8] !== null ? String(r[8]).trim() : '',
      importo: round2_(Math.abs(parseNumber_(r[9]))), metodoPagamento: String(r[10] || '').trim(),
      statoPagamento: String(r[11] || 'Pagato').trim() || 'Pagato',
      ricorrenteRef: r[12] !== '' && r[12] !== null ? String(r[12]).trim() : '',
      note: String(r[13] || '').trim()
    });
  }
  return list.sort(compareMovementsDesc_);
}

function parseProjectRows_(data, movements, targetYear) {
  const defYr = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const movByProj = {};
  (movements || []).forEach(function(m) {
    if (!m.idProgetto) return;
    const b = movByProj[m.idProgetto] || (movByProj[m.idProgetto] = { ent: 0, usc: 0, count: 0 });
    if (m.tipo === 'Entrata') b.ent += m.importo; else b.usc += m.importo;
    b.count++;
  });
  const list = [];
  let nextId = maxNumericId_(data) + 1;
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const nome = String(r[1] || '').trim();
    if (!r[0] && !nome) continue;
    const idStr = String((r[0] !== '' && r[0] !== null) ? r[0] : nextId++).trim();
    const dInizio = parseDateParts_(r[4]);
    const dFine = parseDateParts_(r[5]);
    const budEnt = round2_(parseNumber_(r[7]));
    const budSpe = round2_(parseNumber_(r[8]));
    const saldoPrev = round2_(budEnt - budSpe);
    const meseImp = clamp_(parseInt(r[6], 10) || (dInizio ? dInizio.m : 1), 1, 12);
    const annoBud = dInizio ? (meseImp < dInizio.m ? dInizio.y + 1 : dInizio.y) : defYr;
    const real = movByProj[idStr];
    const entReali = real ? round2_(real.ent) : 0;
    const speReali = real ? round2_(real.usc) : 0;
    const saldoReale = round2_(entReali - speReali);
    list.push({
      rowIndex: i + 3, id: idStr, nome: nome, responsabile: String(r[2] || '').trim(),
      stato: String(r[3] || 'In Corso').trim() || 'In Corso',
      dataInizio: dInizio ? dInizio.iso : '', dataFine: dFine ? dFine.iso : '',
      meseImputazione: meseImp, annoBudget: annoBud,
      budgetEntrate: budEnt, budgetSpese: budSpe, saldoPrevisto: saldoPrev,
      entrateReali: entReali, speseReali: speReali, saldoReale: saldoReale,
      scostamento: round2_(saldoReale - saldoPrev), esito: computeProjectOutcome_(saldoReale, saldoPrev),
      note: String(r[15] || '').trim(), movimentiCount: real ? real.count : 0
    });
  }
  return list;
}

function readSheetData_(aliasKey, startRow, numCols) {
  const sh = getSheetFlex_(aliasKey, false);
  if (!sh || sh.getLastRow() < startRow) return [];
  return sh.getRange(startRow, 1, sh.getLastRow() - startRow + 1, numCols).getValues();
}

function readRecurringCosts_() { return parseRecurringRows_(readSheetData_('RICORRENTI', 3, 24)); }
function readCashMovements_() { return parseMovementRows_(readSheetData_('MOVIMENTI', 2, 14)); }
function readProjects_(movements, targetYear) { return parseProjectRows_(readSheetData_('PROGETTI', 3, 16), movements, targetYear); }

function sumProjectsTotals_(projects) {
  const tot = { budgetEntrate: 0, budgetSpese: 0, saldoPrevisto: 0, entrateReali: 0, speseReali: 0, saldoReale: 0 };
  projects.forEach(function(p) {
    Object.keys(tot).forEach(function(k) { tot[k] += p[k]; });
  });
  Object.keys(tot).forEach(function(k) { tot[k] = round2_(tot[k]); });
  return tot;
}

/* ============================================================================
 * 4. MOTORE DI ANALISI IMPORT CSV + ANALITICA COMMERCIALE + CACHE CHUNKATA
 * ============================================================================ */

function emptyCsvSummary_() {
  return {
    totalRows: 0, corruptedDurationCount: 0, corruptedSample: [], totalDal: 0, totalComp: 0,
    minYear: 2018, maxYear: 2027, years: [], dalByYearMonth: {}, compByYearMonth: {}, compBeyond2027: 0,
    byYearStats: {}, byCategoryYear: {}, topAbbYear: {},
    categories: CATEGORIE_ABB_ORDER.slice(),
    audit: {
      duplicateCount: 0, duplicateSum: 0, duplicateByYear: {}, zeroCount: 0, zeroTopAbb: [],
      futureCount: 0, futureSum: 0, futureItems: [], beyond2027Count: 0, beyond2027Sum: 0, beyond2027Items: [],
      activeCount: 0, activeUniqueClients: 0, activeValue: 0, activeByCategory: [],
      expiryBuckets: {
        expired: { count: 0, val: 0 }, le30: { count: 0, val: 0 }, b31_60: { count: 0, val: 0 },
        b61_90: { count: 0, val: 0 }, gt90: { count: 0, val: 0 }, noEndDate: { count: 0, val: 0 }
      },
      refDate: getTodayRomeParts_().iso
    },
    comm: {
      categories: CATEGORIE_ABB_ORDER.slice(),
      catDalYM: {},
      catCompYM: {},
      catCntYM: {},
      catPosCntYM: {},
      abbHist: [],
      abbTotalUnique: 0
    },
    _sheetLastRow: 0
  };
}

function sumCompBeyondYear_(csv, maxYear) {
  let s = 0;
  Object.keys(csv.compByYearMonth).forEach(function(yk) { if (Number(yk) > maxYear) s += sumArr_(csv.compByYearMonth[yk]); });
  return round2_(s);
}

function isCacheCompatible_(hit, lastRow, todayIso) {
  if (!hit || hit._sheetLastRow !== lastRow || !hit.audit || hit.audit.refDate !== todayIso || !hit.comm) return false;
  const c = hit.comm.categories;
  if (!Array.isArray(c) || c.length !== CATEGORIE_ABB_ORDER.length) return false;
  for (let i = 0; i < CATEGORIE_ABB_ORDER.length; i++) {
    if (c[i] !== CATEGORIE_ABB_ORDER[i]) return false;
  }
  return true;
}

function getCsvSummaryCached_(forceRefresh) {
  const sh = getSheetFlex_('IMPORT_CSV', false);
  const lastRow = sh ? sh.getLastRow() : 0;
  if (!sh || lastRow < 2) return { summary: emptyCsvSummary_(), cacheHit: false };
  const todayIso = getTodayRomeParts_().iso;
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    try {
      const hit = getChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE);
      if (isCacheCompatible_(hit, lastRow, todayIso)) {
        return { summary: hit, cacheHit: true };
      }
    } catch (e) {}
  }
  const summary = analyzeImportCsv_(sh, lastRow);
  try { putChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE, summary, DASH_CONFIG.CSV_CACHE_TTL_SEC); } catch (e) {}
  return { summary: summary, cacheHit: false };
}

function ensureCatArr_(obj, cat, yr) {
  const c = obj[cat] || (obj[cat] = {});
  return c[yr] || (c[yr] = zero12_());
}

function roundCatMap_(obj, maxYr) {
  const out = {};
  Object.keys(obj).forEach(function(cat) {
    out[cat] = {};
    Object.keys(obj[cat]).forEach(function(yk) {
      if (Number(yk) <= maxYr) out[cat][yk] = obj[cat][yk].map(round2_);
    });
  });
  return out;
}

function filterCatIntMap_(obj, maxYr) {
  const out = {};
  Object.keys(obj).forEach(function(cat) {
    out[cat] = {};
    Object.keys(obj[cat]).forEach(function(yk) {
      if (Number(yk) <= maxYr) out[cat][yk] = obj[cat][yk];
    });
  });
  return out;
}

function analyzeImportCsv_(optSheet, optLastRow) {
  const sh = optSheet || getSheetFlex_('IMPORT_CSV', false);
  const lastRow = optLastRow !== undefined ? optLastRow : (sh ? sh.getLastRow() : 0);
  if (!sh || lastRow < 2) return emptyCsvSummary_();
  const numCols = Math.min(sh.getLastColumn(), 18);
  if (numCols < 1) return emptyCsvSummary_();

  const allData = sh.getRange(1, 1, lastRow, numCols).getValues();
  const headers = allData[0].map(normalizeKey_);
  const idx = {
    nome: findCol_(headers, ['nome'], 0), cognome: findCol_(headers, ['cognome'], 1),
    email: findCol_(headers, ['email'], 3), abb: findCol_(headers, ['abbonamento'], 8),
    dal: findCol_(headers, ['dal'], 9), al: findCol_(headers, ['al'], 10),
    stato: findCol_(headers, ['stato'], 11), terminato: findCol_(headers, ['terminato'], 15),
    valore: findCol_(headers, ['valore'], 17)
  };
  const maxCommYr = DASH_CONFIG.MAX_COMM_YEAR;
  const today = getTodayRomeParts_();
  const dalYM = {}, compYM = {}, yrStats = {}, clientSetsByYr = {}, catYr = {}, abbByYr = {};
  const catDalYM = {}, catCompYM = {}, catCntYM = {}, catPosCntYM = {}, abbGlobal = {};
  const zeroAbbCount = {}, seenExact = {}, dupByYr = {}, activeClients = {}, activeCat = {}, catCache = {};
  const expiry = {
    expired: { count: 0, val: 0 }, le30: { count: 0, val: 0 }, b31_60: { count: 0, val: 0 },
    b61_90: { count: 0, val: 0 }, gt90: { count: 0, val: 0 }, noEndDate: { count: 0, val: 0 }
  };
  const corruptedSample = [], futureItems = [], beyond2027Items = [];
  let totalDal = 0, totalComp = 0, compBeyond2027 = 0, corruptedCount = 0, dupCount = 0, dupSum = 0;
  let zeroCount = 0, futureCount = 0, futureSum = 0, beyond2027Count = 0, beyond2027Sum = 0;
  let activeCount = 0, activeValue = 0, minY = 9999, maxY = 0;

  function ensureArr_(obj, yr) { return obj[yr] || (obj[yr] = zero12_()); }

  for (let i = 1; i < allData.length; i++) {
    const r = allData[i];
    const nome = String(r[idx.nome] || '').trim();
    const cognome = String(r[idx.cognome] || '').trim();
    const email = r[idx.email] ? String(r[idx.email]).trim().toLowerCase() : '';
    const abb = String(r[idx.abb] || '').trim();
    const d0 = parseDateParts_(r[idx.dal]);
    const d1 = parseDateParts_(r[idx.al]);
    if (!d0 && !abb && !nome) continue;

    const rawVal = r[idx.valore];
    const val = parseCsvValue_(rawVal, function() {
      corruptedCount++;
      if (corruptedSample.length < 5) corruptedSample.push({ row: i + 1, abb: abb, raw: String(rawVal) });
    });
    const d0Iso = d0 ? d0.iso : '', d1Iso = d1 ? d1.iso : '';
    const yr = d0 ? d0.y : 0, m0 = d0 ? d0.m - 1 : 0;
    const cat = catCache[abb] !== undefined ? catCache[abb] : (catCache[abb] = classifyAbbonamento_(abb));
    const exactKey = makeCsvRowKey_(nome, cognome, email, abb, d0Iso, d1Iso, val);

    if (seenExact[exactKey]) {
      dupCount++; dupSum += val;
      if (yr) dupByYr[yr] = round2_((dupByYr[yr] || 0) + val);
    } else seenExact[exactKey] = true;

    if (val === 0) { zeroCount++; if (abb) zeroAbbCount[abb] = (zeroAbbCount[abb] || 0) + 1; }
    if (d0 && d0.dayNum > today.dayNum) {
      futureCount++; futureSum += val;
      if (futureItems.length < DASH_CONFIG.MAX_FUTURE_AUDIT_ITEMS) futureItems.push({ cliente: (nome + ' ' + cognome).trim(), abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
    }
    if (d1 && d1.y > 2027) {
      beyond2027Count++; beyond2027Sum += val;
      if (beyond2027Items.length < DASH_CONFIG.MAX_BEYOND_2027_ITEMS) beyond2027Items.push({ cliente: (nome + ' ' + cognome).trim(), abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
    }

    const cKey = email || ((nome || cognome) ? (nome.toLowerCase() + '|' + cognome.toLowerCase()) : ('__row_' + i));
    if (normalizeKey_(r[idx.stato]) === 'attivo' && normalizeKey_(r[idx.terminato]) === 'nonterminato') {
      activeCount++; activeValue += val; activeClients[cKey] = true;
      const aCat = activeCat[cat] || (activeCat[cat] = { cat: cat, count: 0, val: 0 });
      aCat.count++; aCat.val += val;
      const diff = d1 ? d1.dayNum - today.dayNum : null;
      const bucket = diff === null ? expiry.noEndDate : diff < 0 ? expiry.expired : diff <= 30 ? expiry.le30
        : diff <= 60 ? expiry.b31_60 : diff <= 90 ? expiry.b61_90 : expiry.gt90;
      bucket.count++; bucket.val += val;
    }

    if (!d0) continue;
    if (yr < minY) minY = yr;
    if (yr > maxY) maxY = yr;
    ensureArr_(dalYM, yr)[m0] += val;
    totalDal += val;

    // Accumulo commerciale mensile per categoria (data inizio DAL)
    if (yr <= maxCommYr) {
      ensureCatArr_(catDalYM, cat, yr)[m0] += val;
      ensureCatArr_(catCntYM, cat, yr)[m0]++;
      if (val > 0) ensureCatArr_(catPosCntYM, cat, yr)[m0]++;
    }

    // Accumulo serie storica per singolo nome abbonamento
    if (abb) {
      const ag = abbGlobal[abb] || (abbGlobal[abb] = { nome: abb, cat: cat, totCnt: 0, totPosCnt: 0, totSum: 0, byYr: {} });
      ag.totCnt++;
      ag.totSum += val;
      if (val > 0) ag.totPosCnt++;
      if (yr <= maxCommYr) {
        const ya = ag.byYr[yr] || (ag.byYr[yr] = [0, 0, 0]); // [nTot, valore, nPositivi]
        ya[0]++; ya[1] += val;
        if (val > 0) ya[2]++;
      }
    }

    const ys = yrStats[yr] || (yrStats[yr] = { anno: yr, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 });
    ys.nAbb++; ys.dal += val;
    if (val === 0) ys.zeroRows++; else { ys.posCount++; ys.posSum += val; }
    (clientSetsByYr[yr] || (clientSetsByYr[yr] = {}))[cKey] = true;
    const cyMap = catYr[cat] || (catYr[cat] = {});
    cyMap[yr] = (cyMap[yr] || 0) + val;
    const yrAbb = abbByYr[yr] || (abbByYr[yr] = {});
    const abbObj = yrAbb[abb] || (yrAbb[abb] = { nome: abb, count: 0, sum: 0 });
    abbObj.count++; abbObj.sum += val;

    if (val !== 0) {
      if (!d1 || d1.dayNum < d0.dayNum) {
        ensureArr_(compYM, yr)[m0] += val;
        if (yr <= maxCommYr) ensureCatArr_(catCompYM, cat, yr)[m0] += val;
        totalComp += val;
        if (yr > 2027) compBeyond2027 += val;
      } else {
        const daily = val / (d1.dayNum - d0.dayNum + 1);
        let cy = d0.y, cm = d0.m;
        while (cy < d1.y || (cy === d1.y && cm <= d1.m)) {
          const sD = (cy === d0.y && cm === d0.m) ? d0.d : 1;
          const eD = (cy === d1.y && cm === d1.m) ? d1.d : daysInMonth_(cy, cm);
          const portion = daily * (eD - sD + 1);
          ensureArr_(compYM, cy)[cm - 1] += portion;
          if (cy <= maxCommYr) ensureCatArr_(catCompYM, cat, cy)[cm - 1] += portion;
          totalComp += portion;
          if (cy > 2027) compBeyond2027 += portion;
          if (cy > maxY) maxY = cy;
          if (++cm > 12) { cm = 1; cy++; }
        }
      }
    }
  }

  const years = [];
  if (minY <= maxY) {
    for (let y = minY; y <= Math.min(maxY, maxCommYr); y++) {
      years.push(y);
      const ys = yrStats[y] || (yrStats[y] = { anno: y, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 });
      ys.comp = round2_(compYM[y] ? sumArr_(compYM[y]) : 0);
      ys.dal = round2_(ys.dal);
      ys.clientiUnici = Object.keys(clientSetsByYr[y] || {}).length;
      ys.ticketMedio = ys.nAbb ? round2_(ys.dal / ys.nAbb) : 0;
      ys.ticketMedioPos = ys.posCount ? round2_(ys.posSum / ys.posCount) : 0;
    }
  }

  const topAbbYear = {};
  Object.keys(abbByYr).forEach(function(yk) {
    topAbbYear[yk] = Object.keys(abbByYr[yk]).map(function(k) {
      const o = abbByYr[yk][k];
      return { nome: o.nome, count: o.count, sum: round2_(o.sum), avg: o.count ? round2_(o.sum / o.count) : 0 };
    }).sort(function(a, b) { return b.sum - a.sum; }).slice(0, 15);
  });
  Object.keys(dalYM).forEach(function(k) { dalYM[k] = dalYM[k].map(round2_); });
  Object.keys(compYM).forEach(function(k) { compYM[k] = compYM[k].map(round2_); });
  Object.keys(catYr).forEach(function(c) { Object.keys(catYr[c]).forEach(function(y) { catYr[c][y] = round2_(catYr[c][y]); }); });
  Object.keys(expiry).forEach(function(k) { expiry[k].val = round2_(expiry[k].val); });

  // Serie storica abbonamenti: include tutti fino a MAX_COMM_ABB_HIST, altrimenti unione top fatturato + top volumi
  const allAbbs = Object.keys(abbGlobal).map(function(k) { return abbGlobal[k]; });
  let selectedAbbs;
  if (allAbbs.length <= DASH_CONFIG.MAX_COMM_ABB_HIST) {
    selectedAbbs = allAbbs;
  } else {
    const half = Math.floor(DASH_CONFIG.MAX_COMM_ABB_HIST / 2);
    const pickedMap = {};
    allAbbs.slice().sort(function(a, b) { return b.totSum - a.totSum; }).slice(0, half)
      .concat(allAbbs.slice().sort(function(a, b) { return (b.totPosCnt - a.totPosCnt) || (b.totCnt - a.totCnt); }).slice(0, half))
      .forEach(function(o) { pickedMap[o.nome] = o; });
    selectedAbbs = Object.keys(pickedMap).map(function(k) { return pickedMap[k]; });
  }
  const abbHist = selectedAbbs.map(function(o) {
    const byYr = {};
    Object.keys(o.byYr).forEach(function(yk) {
      const a = o.byYr[yk];
      byYr[yk] = [a[0], round2_(a[1]), a[2]];
    });
    return {
      nome: o.nome,
      cat: o.cat,
      totCnt: o.totCnt,
      totPosCnt: o.totPosCnt,
      totSum: round2_(o.totSum),
      byYr: byYr
    };
  }).sort(function(a, b) { return b.totSum - a.totSum; });

  return {
    totalRows: allData.length - 1, corruptedDurationCount: corruptedCount, corruptedSample: corruptedSample,
    totalDal: round2_(totalDal), totalComp: round2_(totalComp),
    minYear: minY <= maxY ? minY : 2018, maxYear: maxY || 2027, years: years,
    dalByYearMonth: dalYM, compByYearMonth: compYM, compBeyond2027: round2_(compBeyond2027),
    byYearStats: yrStats, byCategoryYear: catYr, topAbbYear: topAbbYear,
    categories: CATEGORIE_ABB_ORDER.slice(),
    audit: {
      duplicateCount: dupCount, duplicateSum: round2_(dupSum), duplicateByYear: dupByYr, zeroCount: zeroCount,
      zeroTopAbb: Object.keys(zeroAbbCount).map(function(k) { return { nome: k, count: zeroAbbCount[k] }; })
        .sort(function(a, b) { return b.count - a.count; }).slice(0, 8),
      futureCount: futureCount, futureSum: round2_(futureSum), futureItems: futureItems,
      beyond2027Count: beyond2027Count, beyond2027Sum: round2_(beyond2027Sum), beyond2027Items: beyond2027Items,
      activeCount: activeCount, activeUniqueClients: Object.keys(activeClients).length, activeValue: round2_(activeValue),
      activeByCategory: Object.keys(activeCat).map(function(k) { return { cat: k, count: activeCat[k].count, val: round2_(activeCat[k].val) }; })
        .sort(function(a, b) { return b.val - a.val; }),
      expiryBuckets: expiry, refDate: today.iso
    },
    comm: {
      categories: CATEGORIE_ABB_ORDER.slice(),
      catDalYM: roundCatMap_(catDalYM, maxCommYr),
      catCompYM: roundCatMap_(catCompYM, maxCommYr),
      catCntYM: filterCatIntMap_(catCntYM, maxCommYr),
      catPosCntYM: filterCatIntMap_(catPosCntYM, maxCommYr),
      abbHist: abbHist,
      abbTotalUnique: allAbbs.length
    },
    _sheetLastRow: lastRow
  };
}

/* ============================================================================
 * 5. MODELLO FINANZIARIO (QUADRATO, CON PROGETTI ORFANI/OVERRUN E BUDGET DERIVATO)
 * ============================================================================ */

function computeSeasonality_(csv) {
  const w = zero12_();
  let valid = 0;
  DASH_CONFIG.SEASONALITY_YEARS.forEach(function(yr) {
    const arr = csv.dalByYearMonth[String(yr)];
    const sum = arr ? sumArr_(arr) : 0;
    if (sum <= 0) return;
    valid++;
    for (let m = 0; m < 12; m++) w[m] += arr[m] / sum;
  });
  return valid === 0 ? w.map(function() { return 1 / 12; }) : w.map(function(x) { return x / valid; });
}

function buildFinancialModel_(csv, params, recurring, movements, projects, targetYear) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1;
  const startYear = Math.min(DASH_CONFIG.FLOW_START_YEAR, tYear);
  const today = getTodayRomeParts_();

  const rawWeights = computeSeasonality_(csv);
  const weightsRounded = distributeExact_(rawWeights, 10000, 10000);
  const taxRate = clamp_(Number(params.aliquotaFiscalePct) || 0, 0, 1);
  const growthRate = Math.max(-0.99, Number(params.crescitaBudgetPct) || 0);

  const recMonthly = zero12_();
  recurring.forEach(function(c) { if (c.attivo) for (let m = 0; m < 12; m++) recMonthly[m] += c.mesi[m]; });
  const recMonthlyR = recMonthly.map(round2_);
  const recAnnualTotal = round2_(sumArr_(recMonthlyR));

  const projMeta = {}, projBudByYM = {}, projMovTarget = {};
  projects.forEach(function(p) {
    const py = p.annoBudget || tYear;
    projMeta[p.id] = { anno: py, budEnt: p.budgetEntrate, budSpe: p.budgetSpese };
    const pb = projBudByYM[py + '-' + (p.meseImputazione || 1)] || (projBudByYM[py + '-' + (p.meseImputazione || 1)] = { ent: 0, spe: 0 });
    pb.ent += p.budgetEntrate; pb.spe += p.budgetSpese;
  });

  const movByYM = {};
  movements.forEach(function(m) {
    const b = movByYM[m.anno + '-' + m.mese] || (movByYM[m.anno + '-' + m.mese] = { ent: 0, entNonProj: 0, usc: 0, uscNonProj: 0, uscRic: 0 });
    const pm = m.idProgetto ? projMeta[m.idProgetto] : null;
    const isTargetProj = !!(pm && pm.anno === tYear && m.anno === tYear);
    if (m.tipo === 'Entrata') {
      b.ent += m.importo;
      if (isTargetProj) (projMovTarget[m.idProgetto] || (projMovTarget[m.idProgetto] = { ent: zero12_(), usc: zero12_() })).ent[m.mese - 1] += m.importo;
      else b.entNonProj += m.importo;
    } else {
      b.usc += m.importo;
      if (m.ricorrenteRef) b.uscRic += m.importo;
      else if (isTargetProj) (projMovTarget[m.idProgetto] || (projMovTarget[m.idProgetto] = { ent: zero12_(), usc: zero12_() })).usc[m.mese - 1] += m.importo;
      else b.uscNonProj += m.importo;
    }
  });

  Object.keys(projMovTarget).forEach(function(pid) {
    const pm = projMeta[pid], arr = projMovTarget[pid];
    let cumE = 0, cumU = 0, prevOverE = 0, prevOverU = 0;
    for (let m = 0; m < 12; m++) {
      cumE += arr.ent[m]; cumU += arr.usc[m];
      const overE = Math.max(0, round2_(cumE - pm.budEnt));
      const overU = Math.max(0, round2_(cumU - pm.budSpe));
      if (overE > prevOverE || overU > prevOverU) {
        const pb = projBudByYM[tYear + '-' + (m + 1)] || (projBudByYM[tYear + '-' + (m + 1)] = { ent: 0, spe: 0 });
        pb.ent += overE - prevOverE; pb.spe += overU - prevOverU;
        prevOverE = overE; prevOverU = overU;
      }
    }
  });

  const baseArr = csv.dalByYearMonth[String(baseYear)] || zero12_();
  const baseFullYear = sumArr_(baseArr);
  let runRateStag = round2_(baseFullYear);
  if (baseYear < today.y && (baseArr[11] || 0) <= 0) {
    const decW = (rawWeights[11] > 0 && rawWeights[11] < 0.9) ? rawWeights[11] : (1 / 12);
    runRateStag = round2_(Math.max(baseFullYear, sumArr_(baseArr.slice(0, 11)) / (1 - decW)));
  } else if (baseYear === today.y && today.m > 1) {
    const done = today.m - 1;
    const partW = sumArr_(rawWeights.slice(0, done));
    if (partW > 0.05 && partW < 1) runRateStag = round2_(Math.max(baseFullYear, sumArr_(baseArr.slice(0, done)) / partW));
  }

  const budgetRicaviTotal = round2_(runRateStag * (1 + growthRate));
  const budRicMonthly = distributeExact_(rawWeights, Math.round(budgetRicaviTotal * 100), 100);

  const flowRows = [];
  let cassaCum = round2_(params.cassaIniziale), cassaFineBaseYear = cassaCum;

  for (let yr = startYear; yr <= tYear; yr++) {
    const isBud = yr >= tYear;
    const applyRec = yr >= DASH_CONFIG.RECURRING_START_YEAR;
    const dalArr = csv.dalByYearMonth[String(yr)] || zero12_();
    const compArr = csv.compByYearMonth[String(yr)] || zero12_();
    let ytdMargine = 0, ytdTasse = 0;

    for (let m = 1; m <= 12; m++) {
      const mov = movByYM[yr + '-' + m] || { ent: 0, entNonProj: 0, usc: 0, uscNonProj: 0, uscRic: 0 };
      const pb = projBudByYM[yr + '-' + m] || { ent: 0, spe: 0 };
      const ricDal = round2_(dalArr[m - 1] || 0), ricComp = round2_(compArr[m - 1] || 0);
      const movEntTot = round2_(mov.ent), movEntNonProj = round2_(mov.entNonProj);
      const movUscTot = round2_(mov.usc), movUscNonProj = round2_(mov.uscNonProj), movUscRic = round2_(mov.uscRic);
      const recEff = applyRec ? recMonthlyR[m - 1] : 0;
      const recGap = Math.max(0, round2_(recEff - movUscRic));
      const recOverrun = Math.max(0, round2_(movUscRic - recEff));
      const recBudPlusOver = round2_(recEff + recOverrun);
      const entProjBud = isBud ? round2_(pb.ent) : 0, uscProjBud = isBud ? round2_(pb.spe) : 0;

      const entCassaCons = round2_(ricDal + movEntTot);
      const uscCassaCons = round2_(recGap + movUscTot);
      const budRicMese = isBud ? budRicMonthly[m - 1] : ricDal;
      const entPrev = isBud ? round2_(budRicMese + entProjBud + movEntNonProj) : entCassaCons;
      const uscPrev = isBud ? round2_(recBudPlusOver + uscProjBud + movUscNonProj) : uscCassaCons;
      const marginePrev = round2_(entPrev - uscPrev);

      ytdMargine = round2_(ytdMargine + marginePrev);
      const tasse = round2_((ytdMargine > 0 ? round2_(ytdMargine * taxRate) : 0) - ytdTasse);
      ytdTasse = round2_(ytdTasse + tasse);
      const netto = round2_(marginePrev - tasse);
      cassaCum = round2_(cassaCum + netto);
      if (yr === baseYear && m === 12) cassaFineBaseYear = cassaCum;

      flowRows.push({
        periodo: formatIsoYMD_(yr, m, 1), anno: yr, meseNum: m, meseNome: MESI_IT[m - 1], isBudget: isBud,
        ricaviDal: ricDal, ricaviBudgetDal: budRicMese, ricaviComp: ricComp,
        altreEntrateManuali: isBud ? movEntNonProj : movEntTot, altreEntrateManualiTotali: movEntTot,
        entrateProgettiBudget: entProjBud, totaleEntrateCassa: entCassaCons, totaleEntratePreviste: entPrev,
        costiRicorrenti: isBud ? recBudPlusOver : recGap, costiRicorrentiPiano: recEff, ricorrenteOverrun: recOverrun, recGap: recGap,
        usciteManuali: isBud ? movUscNonProj : movUscTot, usciteManualiTotali: movUscTot,
        usciteProgettiBudget: uscProjBud, totaleUsciteCassa: uscCassaCons, totaleUscitePreviste: uscPrev,
        margineCassaCons: round2_(entCassaCons - uscCassaCons), margineCassa: marginePrev,
        margineCE: round2_(round2_(ricComp + movEntTot) - uscCassaCons),
        tasseStimate: tasse, flussoNetto: netto, cassaCumulata: cassaCum,
        scostamentoSoglia: round2_(cassaCum - params.sogliaCassaMinima),
        stato: netto < -0.005 ? 'Deficit' : (cassaCum < params.sogliaCassaMinima ? 'Alert Liquidità' : 'Surplus')
      });
    }
  }

  const budgetRows = flowRows.filter(function(r) { return r.anno === tYear; }).map(function(r) {
    return {
      meseNum: r.meseNum, meseNome: r.meseNome, quotaPct: weightsRounded[r.meseNum - 1],
      ricaviBudgetDal: r.ricaviBudgetDal, giaContrattualizzatiDal: r.ricaviDal,
      gapNuoveVendite: round2_(r.ricaviBudgetDal - r.ricaviDal), compContrattualizzata: r.ricaviComp,
      altreEntrateProgetti: r.entrateProgettiBudget, altreEntrateManualiNonProj: r.altreEntrateManuali,
      totaleEntrate: r.totaleEntratePreviste, costiRicorrenti: r.costiRicorrenti,
      costiRicorrentiPiano: r.costiRicorrentiPiano, ricorrenteOverrun: r.ricorrenteOverrun,
      speseProgetti: r.usciteProgettiBudget, usciteManualiNonProj: r.usciteManuali,
      totaleUscite: r.totaleUscitePreviste, margineOperativo: r.margineCassa,
      tasseStimate: r.tasseStimate, flussoNetto: r.flussoNetto, cassaCumulata: r.cassaCumulata
    };
  });

  return {
    targetYear: tYear, baseYear: baseYear, seasonalityWeights: weightsRounded,
    runRateBaseYear: runRateStag, budgetRicaviTotal: budgetRicaviTotal,
    cassaInizialeTarget: cassaFineBaseYear, recMonthlyTotals: recMonthlyR,
    recAnnualTotal: recAnnualTotal, flowRows: flowRows, budgetRows: budgetRows
  };
}

/* ============================================================================
 * 6. API PUBBLICHE (LETTURA & CRUD BIDIREZIONALE)
 * ============================================================================ */

function buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvCacheHit, omitCsv) {
  const payload = {
    meta: {
      spreadsheetName: getSpreadsheet_().getName(),
      generatedAt: Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm:ss'),
      targetYear: tYear, baseYear: tYear - 1,
      availableYears: csv.years.length ? csv.years : [2025, 2026, 2027],
      csvCacheHit: !!csvCacheHit, elapsedMs: Date.now() - startMs
    },
    params: params, recurring: recurring, movements: movements,
    projects: projects, projectsTotal: sumProjectsTotals_(projects), model: model
  };
  if (!omitCsv) payload.csv = csv;
  return payload;
}

function finalizeMutation_(tYear, state, doSync, startMs, omitCsv) {
  const params = state.params || readConfigParams_();
  const csvRes = state.csvRes || getCsvSummaryCached_(false);
  const recurring = state.recurring || readRecurringCosts_();
  const movements = state.movements || readCashMovements_();
  const projects = state.projects || readProjects_(movements, tYear);
  const model = buildFinancialModel_(csvRes.summary, params, recurring, movements, projects, tYear);
  if (doSync) {
    writeSummarySheets_(csvRes.summary, params, projects, model, tYear, state.targets || {
      flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
    }, !!state.forceFormats);
  }
  return buildPayload_(tYear, csvRes.summary, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
}

function getDashboardData(targetYear, forceRefresh, forceCsvRefresh) {
  const startMs = Date.now();
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  return finalizeMutation_(tYear, { csvRes: getCsvSummaryCached_(forceCsvRefresh === true) }, false, startMs, false);
}

function saveConfigParams(params) {
  return withLock_(function() {
    const startMs = Date.now(), pIn = params || {};
    const tYear = parseInt(pIn.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const cur = readConfigParams_();
    const has = function(k) { return pIn[k] !== undefined && pIn[k] !== null && pIn[k] !== ''; };
    const merged = {
      cassaIniziale: has('cassaIniziale') ? round2_(parseNumber_(pIn.cassaIniziale)) : cur.cassaIniziale,
      crescitaBudgetPct: has('crescitaBudgetPct') ? parsePercent_(pIn.crescitaBudgetPct, cur.crescitaBudgetPct, -0.99, 10) : cur.crescitaBudgetPct,
      aliquotaFiscalePct: has('aliquotaFiscalePct') ? parsePercent_(pIn.aliquotaFiscalePct, cur.aliquotaFiscalePct, 0, 1) : cur.aliquotaFiscalePct,
      sogliaCassaMinima: has('sogliaCassaMinima') ? round2_(parseNumber_(pIn.sogliaCassaMinima)) : cur.sogliaCassaMinima
    };
    return finalizeMutation_(tYear, { params: merged }, true, startMs, pIn.omitCsv);
  });
}

function deleteById_(aliasKey, startRow, numCols, id, isNumeric) {
  const sh = getSheetFlex_(aliasKey, false);
  let rawRows = [], deleted = false, removedRow = null;
  if (sh && sh.getLastRow() >= startRow) {
    rawRows = sh.getRange(startRow, 1, sh.getLastRow() - startRow + 1, numCols).getValues();
    const targetNum = (id === '' || id === null || id === undefined) ? NaN : Number(id);
    const targetStr = (id === null || id === undefined) ? '' : String(id).trim();
    const match = isNumeric ? function(c) { return c !== '' && c !== null && isFinite(targetNum) && targetNum > 0 && Number(c) === targetNum; }
                            : function(c) { return targetStr !== '' && String(c || '').trim() === targetStr; };
    for (let i = 0; i < rawRows.length; i++) {
      if (match(rawRows[i][0])) {
        removedRow = rawRows.splice(i, 1)[0];
        sh.deleteRow(i + startRow);
        deleted = true;
        break;
      }
    }
  }
  return { sh: sh, rawRows: rawRows, deleted: deleted, removedRow: removedRow };
}

function saveRecurringCost(item) {
  return withLock_(function() {
    const startMs = Date.now(), inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const sh = getSheetFlex_('RICORRENTI', true);
    const lastRow = ensureHeaders_(sh, 3, [
      ['ID_Costo','Voce_Costo','Categoria','Fornitore','Importo_Singola_Scadenza','Frequenza','Mese_Inizio','Giorno_Addebito','Attivo','Equivalente_Mensile','Impatto_Annuo_Stimato','Note','1','2','3','4','5','6','7','8','9','10','11','12'],
      ['TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',0,0,'',0,0,0,0,0,0,0,0,0,0,0,0]
    ]);
    const rawRows = lastRow >= 3 ? sh.getRange(3, 1, lastRow - 2, 24).getValues() : [];
    let id = parseInt(inp.id, 10) || 0, targetIdx = -1, maxId = 0, emptyIdx = -1;
    for (let i = 0; i < rawRows.length; i++) {
      const rId = Number(rawRows[i][0]) || 0;
      if (rId > maxId) maxId = rId;
      if (id && rId === id) targetIdx = i;
      if (emptyIdx === -1 && !rawRows[i][0] && !String(rawRows[i][1] || '').trim()) emptyIdx = i;
    }
    if (targetIdx === -1) { id = id || (maxId + 1); targetIdx = emptyIdx !== -1 ? emptyIdx : rawRows.length; }
    const targetRow = targetIdx + 3;
    const importo = round2_(parseNumber_(inp.importo));
    const freq = String(inp.frequenza || 'Mensile').trim();
    const meseInizio = clamp_(parseInt(inp.meseInizio, 10) || 1, 1, 12);
    const attivo = inp.attivo === true || isTruthyFlag_(inp.attivo);
    const schedule = computeRecurringMonthlySchedule_(importo, freq, meseInizio, attivo);
    const annuo = round2_(sumArr_(schedule));
    const rowData = [
      id, String(inp.voce || '').trim(), String(inp.categoria || 'Altro').trim(), String(inp.fornitore || '').trim(),
      importo, freq, meseInizio, clamp_(parseInt(inp.giornoAddebito, 10) || 1, 1, 31),
      attivo ? 'Sì' : 'No', round2_(annuo / 12), annuo, String(inp.note || '').trim()
    ].concat(schedule);
    sh.getRange(targetRow, 1, 1, 24).setValues([rowData]);
    if (targetRow > lastRow) { sh.getRange(targetRow, 5).setNumberFormat('#,##0.00'); sh.getRange(targetRow, 10, 1, 2).setNumberFormat('#,##0.00'); sh.getRange(targetRow, 13, 1, 12).setNumberFormat('#,##0.00'); }
    rawRows[targetIdx] = rowData;
    const recurring = parseRecurringRows_(rawRows);
    writeRecurringTotalsRowOnly_(sh, recurring, false);
    return finalizeMutation_(tYear, { recurring: recurring }, true, startMs, inp.omitCsv);
  });
}

function deleteRecurringCost(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now(), tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const res = deleteById_('RICORRENTI', 3, 24, id, true);
    const recurring = parseRecurringRows_(res.rawRows);
    if (res.sh && res.deleted) writeRecurringTotalsRowOnly_(res.sh, recurring, false);
    return finalizeMutation_(tYear, { recurring: recurring }, res.deleted, startMs, omitCsv);
  });
}

function saveProject(item) {
  return withLock_(function() {
    const startMs = Date.now(), inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const sh = getSheetFlex_('PROGETTI', true);
    const lastRow = ensureHeaders_(sh, 3, [
      ['ID_Progetto','Nome_Progetto','Responsabile','Stato','Data_Inizio','Data_Fine_Prevista','Mese_Imputazione_Budget','Budget_Entrate_Previste','Budget_Spese_Previste','Saldo_Previsto','Entrate_Reali','Spese_Reali','Saldo_Reale','Scostamento_Budget','Esito','Note'],
      ['TOTALE PROGETTI','','','','','','',0,0,0,0,0,0,0,'In Pareggio','']
    ]);
    const rawRows = lastRow >= 3 ? sh.getRange(3, 1, lastRow - 2, 16).getValues() : [];
    let id = (inp.id !== undefined && inp.id !== null && inp.id !== '') ? String(inp.id).trim() : '';
    let targetIdx = -1, maxId = 0, emptyIdx = -1;
    for (let i = 0; i < rawRows.length; i++) {
      const sid = String(rawRows[i][0] || '').trim(), rid = parseInt(sid, 10) || 0;
      if (rid > maxId) maxId = rid;
      if (id && sid === id) targetIdx = i;
      if (emptyIdx === -1 && !sid && !String(rawRows[i][1] || '').trim()) emptyIdx = i;
    }
    if (targetIdx === -1) { id = id || String(maxId + 1); targetIdx = emptyIdx !== -1 ? emptyIdx : rawRows.length; }
    const targetRow = targetIdx + 3;
    const movements = readCashMovements_();
    let entReali = 0, speReali = 0;
    movements.forEach(function(m) { if (m.idProgetto === id) { if (m.tipo === 'Entrata') entReali += m.importo; else speReali += m.importo; } });
    const dInizio = parseDateParts_(inp.dataInizio), dFine = parseDateParts_(inp.dataFine);
    const budEnt = round2_(parseNumber_(inp.budgetEntrate)), budSpe = round2_(parseNumber_(inp.budgetSpese));
    const saldoPrev = round2_(budEnt - budSpe);
    entReali = round2_(entReali); speReali = round2_(speReali);
    const saldoReale = round2_(entReali - speReali);
    const rowData = [
      id, String(inp.nome || '').trim(), String(inp.responsabile || '').trim(), String(inp.stato || 'In Corso').trim(),
      dInizio ? dInizio.iso : '', dFine ? dFine.iso : '', clamp_(parseInt(inp.meseImputazione, 10) || (dInizio ? dInizio.m : 1), 1, 12),
      budEnt, budSpe, saldoPrev, entReali, speReali, saldoReale, round2_(saldoReale - saldoPrev),
      computeProjectOutcome_(saldoReale, saldoPrev), String(inp.note || '').trim()
    ];
    sh.getRange(targetRow, 1, 1, 16).setValues([rowData]);
    if (targetRow > lastRow) sh.getRange(targetRow, 8, 1, 7).setNumberFormat('#,##0.00');
    rawRows[targetIdx] = rowData;
    const projects = parseProjectRows_(rawRows, movements, tYear);
    writeProjectTotalsRowOnly_(sh, projects, false);
    return finalizeMutation_(tYear, { movements: movements, projects: projects }, true, startMs, inp.omitCsv);
  });
}

function deleteProject(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now(), tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const res = deleteById_('PROGETTI', 3, 16, id, false);
    const movements = readCashMovements_();
    const projects = parseProjectRows_(res.rawRows, movements, tYear);
    if (res.sh && res.deleted) writeProjectTotalsRowOnly_(res.sh, projects, false);
    return finalizeMutation_(tYear, { movements: movements, projects: projects }, res.deleted, startMs, omitCsv);
  });
}

function saveCashMovement(item) {
  return withLock_(function() {
    const startMs = Date.now(), inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureHeaders_(sh, 2, [['ID_Movimento','Data','Anno','Mese','Tipo','Categoria','Descrizione','Controparte','ID_Progetto','Importo_EUR','Metodo_Pagamento','Stato_Pagamento','Ricorrente_Ref','Note']]);
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];
    let id = Math.max(0, parseInt(inp.id, 10) || 0), targetIdx = -1, maxId = 0, oldProjId = '';
    for (let i = 0; i < rawRows.length; i++) {
      const rid = Number(rawRows[i][0]) || 0;
      if (rid > maxId) maxId = rid;
      if (id && rid === id) { targetIdx = i; oldProjId = rawRows[i][8] !== '' && rawRows[i][8] !== null ? String(rawRows[i][8]).trim() : ''; }
    }
    if (targetIdx === -1) { id = id || (maxId + 1); targetIdx = rawRows.length; }
    const targetRow = targetIdx + 2;
    const dp = parseDateParts_(inp.data) || getTodayRomeParts_();
    const newProjId = (inp.idProgetto !== undefined && inp.idProgetto !== null) ? String(inp.idProgetto).trim() : '';
    const rowData = [
      id, dp.iso, dp.y, dp.m, classifyMovementType_(inp.tipo), String(inp.categoria || 'Altro').trim(),
      String(inp.descrizione || '').trim(), String(inp.controparte || '').trim(), newProjId,
      round2_(Math.abs(parseNumber_(inp.importo))), String(inp.metodoPagamento || '').trim(),
      String(inp.statoPagamento || 'Pagato').trim(),
      (inp.ricorrenteRef !== undefined && inp.ricorrenteRef !== null) ? String(inp.ricorrenteRef).trim() : '',
      String(inp.note || '').trim()
    ];
    sh.getRange(targetRow, 1, 1, 14).setValues([rowData]);
    if (targetRow > lastRow) { sh.getRange(targetRow, 2).setNumberFormat('yyyy-mm-dd'); sh.getRange(targetRow, 10).setNumberFormat('#,##0.00'); }
    rawRows[targetIdx] = rowData;
    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements, tYear);
    const affected = [oldProjId, newProjId].filter(function(x, i, a) { return x && a.indexOf(x) === i; });
    if (affected.length) refreshProjectRollupsSelective_(getSheetFlex_('PROGETTI', false), projects, affected, false);
    return finalizeMutation_(tYear, { movements: movements, projects: projects }, true, startMs, inp.omitCsv);
  });
}

function deleteCashMovement(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now(), tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const res = deleteById_('MOVIMENTI', 2, 14, id, true);
    const oldProjId = (res.removedRow && res.removedRow[8] !== '' && res.removedRow[8] !== null) ? String(res.removedRow[8]).trim() : '';
    const movements = parseMovementRows_(res.rawRows);
    const projects = readProjects_(movements, tYear);
    if (res.deleted && oldProjId) refreshProjectRollupsSelective_(getSheetFlex_('PROGETTI', false), projects, [oldProjId], false);
    return finalizeMutation_(tYear, { movements: movements, projects: projects }, res.deleted, startMs, omitCsv);
  });
}

function generaMovimentiDaRicorrenti(anno, mese, statoPagamento, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const yr = parseInt(anno, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const ms = clamp_(parseInt(mese, 10) || 1, 1, 12);
    const tYear = parseInt(targetYear, 10) || yr;
    const recurring = readRecurringCosts_();
    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureHeaders_(sh, 2, [['ID_Movimento','Data','Anno','Mese','Tipo','Categoria','Descrizione','Controparte','ID_Progetto','Importo_EUR','Metodo_Pagamento','Stato_Pagamento','Ricorrente_Ref','Note']]);
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];

    const existingKeys = {};
    let maxId = 0;
    rawRows.forEach(function(r) {
      if ((Number(r[0]) || 0) > maxId) maxId = Number(r[0]);
      if (r[12] !== '' && r[12] !== null) {
        const dp = parseDateParts_(r[1]);
        existingKeys[String(r[12]).trim() + '|' + (dp ? dp.y : (parseInt(r[2], 10) || 0)) + '|' + (dp ? dp.m : (parseInt(r[3], 10) || 0))] = true;
      }
    });

    const maxDay = daysInMonth_(yr, ms), newRows = [];
    recurring.forEach(function(c) {
      const amt = c.attivo ? (c.mesi[ms - 1] || 0) : 0;
      const key = c.id + '|' + yr + '|' + ms;
      if (amt <= 0 || existingKeys[key]) return;
      const row = [
        ++maxId, formatIsoYMD_(yr, ms, clamp_(c.giornoAddebito || 1, 1, maxDay)), yr, ms, 'Uscita',
        c.categoria || 'Costi Ricorrenti', c.voce, c.fornitore || '', '', round2_(amt), '',
        statoPagamento || 'Previsto', String(c.id), 'Generato da costo ricorrente (' + c.frequenza + ')'
      ];
      newRows.push(row); rawRows.push(row);
    });

    if (newRows.length) {
      const startRow = Math.max(2, lastRow + 1);
      sh.getRange(startRow, 1, newRows.length, 14).setValues(newRows);
      sh.getRange(startRow, 2, newRows.length, 1).setNumberFormat('yyyy-mm-dd');
      sh.getRange(startRow, 10, newRows.length, 1).setNumberFormat('#,##0.00');
    }
    const movements = parseMovementRows_(rawRows);
    return {
      createdCount: newRows.length,
      data: finalizeMutation_(tYear, { recurring: recurring, movements: movements }, newRows.length > 0, startMs, omitCsv)
    };
  });
}

function importCsvRows(csvText, mode, targetYear) {
  return withLock_(function() {
    const startMs = Date.now(), tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    if (!csvText || !String(csvText).trim()) throw new Error('File CSV vuoto o non valido.');
    const clean = String(csvText).replace(/^\uFEFF/, '');
    const first = clean.split(/\r?\n/, 1)[0] || '';
    const parsed = Utilities.parseCsv(clean, first.split(';').length >= first.split(',').length ? ';' : ',');
    if (!parsed || parsed.length < 2) throw new Error('Il file CSV non contiene righe dati oltre all\'intestazione.');

    const stdKeys = STD_CSV_HEADERS.map(normalizeKey_);
    const hNorm = parsed[0].map(function(h) { return normalizeKey_(String(h || '').trim()); });
    const hasCsvHdr = hNorm.indexOf('dal') !== -1 || hNorm.indexOf('valore') !== -1 || hNorm.indexOf('abbonamento') !== -1;
    const srcMap = stdKeys.map(function(k, i) { const f = hNorm.indexOf(k); return f !== -1 ? f : (hasCsvHdr ? -1 : i); });

    const outRows = [];
    for (let i = 1; i < parsed.length; i++) {
      const r = parsed[i];
      if (!r || r.length < 3 || !r.some(function(c) { return c !== undefined && c !== null && String(c).trim() !== ''; })) continue;
      const row = new Array(18).fill('');
      for (let s = 0; s < 18; s++) { const si = srcMap[s]; if (si >= 0 && si < r.length) row[s] = String(r[si] || '').trim(); }
      const d0 = parseDateParts_(row[9]), d1 = parseDateParts_(row[10]);
      row[9] = d0 ? d0.iso : row[9];
      row[10] = d1 ? d1.iso : row[10];
      row[17] = round2_(parseCsvValue_(row[17]));
      outRows.push(row);
    }

    const sh = getSheetFlex_('IMPORT_CSV', true);
    let importedCount = 0, skippedCount = 0, newLastRow = sh.getLastRow();

    if (mode === 'append' && newLastRow >= 2) {
      const shCols = Math.max(18, sh.getLastColumn());
      const eHdr = sh.getRange(1, 1, 1, shCols).getValues()[0].map(normalizeKey_);
      const hasExistingHdr = eHdr.indexOf('dal') !== -1 || eHdr.indexOf('valore') !== -1 || eHdr.indexOf('abbonamento') !== -1;
      const eIdx = {
        nome: findCol_(eHdr, ['nome'], 0), cognome: findCol_(eHdr, ['cognome'], 1), email: findCol_(eHdr, ['email'], 3),
        abb: findCol_(eHdr, ['abbonamento'], 8), dal: findCol_(eHdr, ['dal'], 9), al: findCol_(eHdr, ['al'], 10), valore: findCol_(eHdr, ['valore'], 17)
      };
      const seen = {};
      sh.getRange(2, 1, newLastRow - 1, shCols).getValues().forEach(function(er) {
        const ed0 = parseDateParts_(er[eIdx.dal]), ed1 = parseDateParts_(er[eIdx.al]);
        seen[makeCsvRowKey_(String(er[eIdx.nome] || '').trim(), String(er[eIdx.cognome] || '').trim(), String(er[eIdx.email] || '').trim(),
          String(er[eIdx.abb] || '').trim(), ed0 ? ed0.iso : String(er[eIdx.dal] || '').trim(),
          ed1 ? ed1.iso : String(er[eIdx.al] || '').trim(), parseCsvValue_(er[eIdx.valore]))] = true;
      });
      const toAppend = [];
      outRows.forEach(function(nr) {
        const key = makeCsvRowKey_(nr[0], nr[1], nr[3], nr[8], nr[9], nr[10], nr[17]);
        if (seen[key]) { skippedCount++; return; }
        seen[key] = true;
        const mapped = new Array(shCols).fill('');
        for (let s = 0; s < 18; s++) {
          const dst = eHdr.indexOf(stdKeys[s]);
          if (dst !== -1) mapped[dst] = nr[s]; else if (!hasExistingHdr && s < shCols) mapped[s] = nr[s];
        }
        toAppend.push(mapped);
      });
      if (toAppend.length) {
        const sr = newLastRow + 1;
        sh.getRange(sr, eIdx.dal + 1, toAppend.length, 1).setNumberFormat('@');
        sh.getRange(sr, eIdx.al + 1, toAppend.length, 1).setNumberFormat('@');
        sh.getRange(sr, eIdx.valore + 1, toAppend.length, 1).setNumberFormat('0.00');
        sh.getRange(sr, 1, toAppend.length, shCols).setValues(toAppend);
        newLastRow += toAppend.length;
      }
      importedCount = toAppend.length;
    } else {
      sh.clearContents();
      sh.getRange(1, 1, 1, 18).setValues([STD_CSV_HEADERS]);
      if (outRows.length) {
        sh.getRange(2, 10, outRows.length, 2).setNumberFormat('@');
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
        sh.getRange(2, 1, outRows.length, 18).setValues(outRows);
      }
      importedCount = outRows.length; newLastRow = outRows.length + 1;
    }

    clearCsvCache_();
    const csv = analyzeImportCsv_(sh, newLastRow);
    try { putChunkedCache_(CacheService.getScriptCache(), DASH_CONFIG.CSV_CACHE_BASE, csv, DASH_CONFIG.CSV_CACHE_TTL_SEC); } catch (e) {}
    return {
      importedCount: importedCount, skippedCount: skippedCount, mode: mode || 'replace',
      data: finalizeMutation_(tYear, {
        csvRes: { summary: csv, cacheHit: false }, forceFormats: true,
        targets: { flusso: true, budget: true, kpi: true, stagionalita: true, ricaviStorici: true }
      }, true, startMs, false)
    };
  });
}

/* ============================================================================
 * 7. SINCRONIZZAZIONE E SCRITTURA FOGLI RIEPILOGO
 * ============================================================================ */

function ensureHeaders_(sh, minRows, headerRows) {
  const lr = sh.getLastRow();
  if (lr >= minRows || (lr >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '')) return lr;
  sh.getRange(1, 1, headerRows.length, headerRows[0].length).setValues(headerRows);
  return headerRows.length;
}

function writeRecurringTotalsRowOnly_(sh, list, applyFormats) {
  const sumM = zero12_();
  let sumEq = 0, sumAnn = 0;
  list.forEach(function(c) {
    if (!c.attivo) return;
    sumEq += c.equivMensile; sumAnn += c.impattoAnnuo;
    for (let m = 0; m < 12; m++) sumM[m] += c.mesi[m];
  });
  sh.getRange(2, 1, 1, 24).setValues([['TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',round2_(sumEq),round2_(sumAnn),''].concat(sumM.map(round2_))]);
  if (applyFormats) { sh.getRange(2, 10, 1, 2).setNumberFormat('#,##0.00'); sh.getRange(2, 13, 1, 12).setNumberFormat('#,##0.00'); }
}

function writeProjectTotalsRowOnly_(sh, projects, applyFormats) {
  const t = sumProjectsTotals_(projects);
  sh.getRange(2, 1, 1, 16).setValues([[
    'TOTALE PROGETTI','','','','','','', t.budgetEntrate, t.budgetSpese, t.saldoPrevisto,
    t.entrateReali, t.speseReali, t.saldoReale, round2_(t.saldoReale - t.saldoPrevisto),
    computeProjectOutcome_(t.saldoReale, t.saldoPrevisto), ''
  ]]);
  if (applyFormats) sh.getRange(2, 8, 1, 7).setNumberFormat('#,##0.00');
}

function refreshProjectRollupsSelective_(sh, projects, affectedIds, applyFormats) {
  if (!sh || sh.getLastRow() < 2) return;
  if (sh.getLastRow() >= 3 && projects.length) {
    if (affectedIds === null) {
      const minR = projects[0].rowIndex, span = projects[projects.length - 1].rowIndex - minR + 1;
      const blk = span === projects.length ? new Array(span) : sh.getRange(minR, 10, span, 6).getValues();
      projects.forEach(function(p) { blk[p.rowIndex - minR] = [p.saldoPrevisto, p.entrateReali, p.speseReali, p.saldoReale, p.scostamento, p.esito]; });
      sh.getRange(minR, 10, span, 6).setValues(blk);
      if (applyFormats) sh.getRange(minR, 8, span, 7).setNumberFormat('#,##0.00');
    } else {
      const map = {};
      affectedIds.forEach(function(id) { map[String(id).trim()] = true; });
      projects.forEach(function(p) { if (map[p.id]) sh.getRange(p.rowIndex, 10, 1, 6).setValues([[p.saldoPrevisto, p.entrateReali, p.speseReali, p.saldoReale, p.scostamento, p.esito]]); });
    }
  }
  writeProjectTotalsRowOnly_(sh, projects, applyFormats);
}

function writeMatrixSmart_(sh, matrix, numCols, formatFn, forceFormats, clearTrailing) {
  const prevLast = sh.getLastRow(), nRows = matrix.length;
  if (nRows > 0) sh.getRange(1, 1, nRows, numCols).setValues(matrix);
  if (clearTrailing && prevLast > nRows) sh.getRange(nRows + 1, 1, prevLast - nRows, numCols).clearContent();
  if (formatFn && (forceFormats || prevLast === 0 || prevLast < nRows)) formatFn(sh, nRows, numCols);
}

function buildStagBlock_(title, totalLabel, byYM, yrs, lastColLabel, lastColVals, lastColTotal) {
  const rows = [[title].concat(yrs.map(String)).concat(['Totale Riga', lastColLabel])];
  for (let m = 0; m < 12; m++) {
    let rSum = 0;
    const row = [MESI_IT[m]];
    yrs.forEach(function(y) { const v = round2_((byYM[String(y)] || [])[m] || 0); row.push(v); rSum += v; });
    row.push(round2_(rSum), lastColVals ? lastColVals[m] : '');
    rows.push(row);
  }
  const tot = [totalLabel];
  let grand = 0;
  yrs.forEach(function(y) { const v = round2_(sumArr_(byYM[String(y)] || [])); tot.push(v); grand += v; });
  tot.push(round2_(grand), lastColTotal !== undefined ? lastColTotal : '');
  rows.push(tot);
  return rows;
}

function writeSummarySheets_(csv, params, projects, model, targetYear, targets, forceFormats) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1, prevYear = tYear - 2, maxDispYr = Math.max(2027, tYear);

  if (targets.flusso) {
    const sh = getSheetFlex_('FLUSSO', true);
    const mat = [['Periodo','Anno','Mese_Num','Mese_Nome','Ricavi_Abb_DAL','Ricavi_Abb_Competenza','Altre_Entrate_e_Progetti','Totale_Entrate_Cassa','Costi_Ricorrenti_Netti','Uscite_Manuali_Cassa','Uscite_Progetti_Budget','Totale_Uscite_Cassa','Margine_Cassa_Mensile','Margine_CE_Competenza','Tasse_Stimate_YTD','Cassa_Cumulata','Scostamento_vs_Soglia','Stato_Mese']];
    model.flowRows.forEach(function(r) {
      mat.push([r.periodo,r.anno,r.meseNum,r.meseNome,r.isBudget?r.ricaviBudgetDal:r.ricaviDal,r.ricaviComp,r.isBudget?round2_(r.entrateProgettiBudget+r.altreEntrateManuali):r.altreEntrateManuali,r.totaleEntratePreviste,r.costiRicorrenti,r.usciteManuali,r.usciteProgettiBudget,r.totaleUscitePreviste,r.margineCassa,r.margineCE,r.tasseStimate,r.cassaCumulata,r.scostamentoSoglia,r.stato]);
    });
    writeMatrixSmart_(sh, mat, 18, function(s, n) { if (n > 1) s.getRange(2, 5, n - 1, 13).setNumberFormat('#,##0.00'); }, forceFormats, true);
  }

  if (targets.budget) {
    const sh = getSheetFlex_('BUDGET', true);
    const mat = [
      ['BUDGET PREVISIONALE ' + tYear + ' - CONTO ECONOMICO E CASSA MENSILE','','','','','','','','','','','','',''],
      ['Run-Rate FY' + baseYear + ' (EUR)', model.runRateBaseYear, 'Crescita ' + tYear + ' %', params.crescitaBudgetPct, 'Budget Ricavi ' + tYear, model.budgetRicaviTotal, 'Cassa Iniziale ' + tYear, model.cassaInizialeTarget,'','','','','',''],
      ['Voce'].concat(MESI_BREVE_IT).concat(['Totale'])
    ];
    const push = function(lbl, key, isPct, isEnd) {
      const a = model.budgetRows.map(function(r) { return r[key]; });
      mat.push([lbl].concat(a).concat([isPct ? round4_(sumArr_(a)) : (isEnd ? a[11] : round2_(sumArr_(a)))]));
    };
    push('Quota Stagionalità % (2022–2025)', 'quotaPct', true, false);
    push('Ricavi Abbonamenti Budget ' + tYear + ' (DAL)', 'ricaviBudgetDal', false, false);
    push('Ricavi Già Contrattualizzati ' + tYear + ' (DAL)', 'giaContrattualizzatiDal', false, false);
    push('Gap da Coprire con Nuove Vendite', 'gapNuoveVendite', false, false);
    push('Ricavi Competenza Contrattualizzati (Pro-Rata)', 'compContrattualizzata', false, false);
    push('Altre Entrate da Progetti Previste (incl. overrun)', 'altreEntrateProgetti', false, false);
    push('Altre Entrate Manuali Extra-Progetto', 'altreEntrateManualiNonProj', false, false);
    push('Totale Entrate Previste ' + tYear, 'totaleEntrate', false, false);
    push('Costi Ricorrenti Previsti (incl. overrun)', 'costiRicorrenti', false, false);
    push('Spese da Progetti Previste (incl. overrun)', 'speseProgetti', false, false);
    push('Altre Uscite Manuali Extra-Progetto', 'usciteManualiNonProj', false, false);
    push('Totale Uscite Previste ' + tYear, 'totaleUscite', false, false);
    push('Margine Operativo Mensile Previsto', 'margineOperativo', false, false);
    push('Tasse Stimate (Conguaglio YTD)', 'tasseStimate', false, false);
    push('Flusso di Cassa Netto Previsto', 'flussoNetto', false, false);
    push('Cassa Cumulata Prevista', 'cassaCumulata', false, true);
    writeMatrixSmart_(sh, mat, 14, function(s, n) {
      s.getRange(2, 2).setNumberFormat('#,##0.00'); s.getRange(2, 4).setNumberFormat('0.00%');
      s.getRange(2, 6).setNumberFormat('#,##0.00'); s.getRange(2, 8).setNumberFormat('#,##0.00');
      s.getRange(4, 2, 1, 13).setNumberFormat('0.00%'); s.getRange(5, 2, n - 4, 13).setNumberFormat('#,##0.00');
    }, forceFormats, true);
  }

  if (targets.kpi) {
    const sh = getSheetFlex_('KPI', true);
    const yPrev = csv.byYearStats[prevYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yBase = csv.byYearStats[baseYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yTarget = csv.byYearStats[tYear] || { dal: 0, comp: 0 };
    const baseDec = model.flowRows.find(function(fr) { return fr.anno === baseYear && fr.meseNum === 12; });
    const cBaseEnd = baseDec ? baseDec.cassaCumulata : 0;
    const cTargetEnd = (model.budgetRows[11] || {}).cassaCumulata || 0;
    const projTot = sumProjectsTotals_(projects), eb = csv.audit.expiryBuckets;
    const compBeyond = sumCompBeyondYear_(csv, maxDispYr);
    const mat = [
      ['PARAMETRI CONFIGURABILI', 'Valore', 'Note', ''],
      ['Cassa Iniziale (01/01/' + DASH_CONFIG.FLOW_START_YEAR + ')', params.cassaIniziale, 'Saldo iniziale editabile (EUR)', ''],
      ['Crescita Ricavi Budget ' + tYear + ' %', params.crescitaBudgetPct, 'Driver crescita su Run-Rate ' + baseYear, ''],
      ['Aliquota Fiscale Stimata %', params.aliquotaFiscalePct, 'Impatto fiscale con conguaglio YTD', ''],
      ['Soglia Alert Cassa Minima (EUR)', params.sogliaCassaMinima, 'Soglia minima di liquidità', ''],
      ['Run-Rate Stagionalizzato FY' + baseYear, model.runRateBaseYear, 'Stima automatica FY' + baseYear, ''],
      ['ALERT AUDIT CSV (' + csv.audit.refDate + ')', 'Metrica', 'Dettaglio Riconciliazione', ''],
      ['Righe Duplicate Esatte', csv.audit.duplicateCount, 'Somma € ' + round2_(csv.audit.duplicateSum), ''],
      ['Righe con Valore €0,00', csv.audit.zeroCount, 'Inclusi omaggi, Drop In e Gift', ''],
      ['Righe con Data DAL Futura', csv.audit.futureCount, 'Valore € ' + round2_(csv.audit.futureSum), ''],
      ['Contratti Attivi', csv.audit.activeCount, csv.audit.activeUniqueClients + ' clienti | € ' + csv.audit.activeValue + ' (' + ((eb.expired||{}).count||0) + ' scad., ' + eb.le30.count + ' <=30gg)', ''],
      ['Residuo Competenza ' + (maxDispYr + 1) + '+', compBeyond, 'Quota pro-rata oltre ' + maxDispYr, ''],
      ['Celle VALORE corrotte (Durata)', csv.corruptedDurationCount, csv.corruptedDurationCount ? 'Usare Importa CSV nella Web App!' : 'OK - tutte numeriche', ''],
      ['QUADRO KPI RIEPILOGATIVO', 'Valore', 'Confronto / Target', 'Fonte / Stato'],
      ['Ricavi Storici Totali CSV (DAL)', csv.totalDal, csv.totalComp, 'Quadratura diff: € ' + round2_(csv.totalDal - csv.totalComp)],
      ['Ricavi ' + prevYear + ' (DAL)', yPrev.dal, yPrev.nAbb, yPrev.clientiUnici + ' clienti unici'],
      ['Ricavi ' + baseYear + ' Consuntivo (DAL)', yBase.dal, yPrev.dal ? round4_(yBase.dal / yPrev.dal - 1) : 0, yBase.nAbb + ' abb. | ' + yBase.clientiUnici + ' clienti'],
      ['Ricavi ' + baseYear + ' Competenza Pro-Rata', yBase.comp, yPrev.comp ? round4_(yBase.comp / yPrev.comp - 1) : 0, 'Pro-rata DAL–AL'],
      ['Stima FY' + baseYear + ' Stagionalizzata', model.runRateBaseYear, yPrev.dal ? round4_(model.runRateBaseYear / yPrev.dal - 1) : 0, 'Stima dinamica mesi conclusi'],
      ['Budget Ricavi ' + tYear + ' (DAL)', model.budgetRicaviTotal, params.crescitaBudgetPct, 'Target su Run-Rate ' + baseYear],
      ['Ricavi Contrattualizzati ' + tYear + ' (Comp.)', yTarget.comp || 0, model.budgetRicaviTotal ? round4_((yTarget.comp || 0) / model.budgetRicaviTotal) : 0, 'Copertura da contratti attivi'],
      ['Ticket Medio ' + baseYear + ' (Positivo)', yBase.ticketMedioPos, yPrev.ticketMedioPos, 'vs ' + prevYear],
      ['Valore Contratti Attivi', csv.audit.activeValue, csv.audit.activeCount, 'Contratti attivi non terminati'],
      ['Costi Ricorrenti Annui Stimati', model.recAnnualTotal, round2_(model.recAnnualTotal / 12), 'Equiv. mensile col. C (dal ' + DASH_CONFIG.RECURRING_START_YEAR + ')'],
      ['Saldo Progetti (Previsto vs Reale)', projTot.saldoPrevisto, projTot.saldoReale, projects.length + ' progetti registrati'],
      ['Cassa Cumulata Fine ' + baseYear, cBaseEnd, params.sogliaCassaMinima, cBaseEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia'],
      ['Cassa Cumulata Prevista Fine ' + tYear, cTargetEnd, round2_(cTargetEnd - cBaseEnd), cTargetEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia']
    ];
    writeMatrixSmart_(sh, mat, 4, function(s) {
      s.getRange(2, 2).setNumberFormat('#,##0.00'); s.getRange(3, 2, 2, 1).setNumberFormat('0.00%');
      s.getRange(5, 2, 2, 1).setNumberFormat('#,##0.00'); s.getRange(12, 2).setNumberFormat('#,##0.00');
      s.getRange(15, 2, 13, 1).setNumberFormat('#,##0.00'); s.getRange(15, 3).setNumberFormat('#,##0.00');
      s.getRange(16, 3).setNumberFormat('0'); s.getRange(17, 3, 5, 1).setNumberFormat('0.00%');
      s.getRange(22, 3).setNumberFormat('#,##0.00'); s.getRange(23, 3).setNumberFormat('0');
      s.getRange(24, 3, 4, 1).setNumberFormat('#,##0.00');
    }, forceFormats, false);
  }

  if (targets.stagionalita) {
    const sh = getSheetFlex_('STAGIONALITA', true);
    const yrs = [];
    for (let y = 2018; y <= maxDispYr; y++) yrs.push(y);
    const nCols = yrs.length + 3;
    const reconRow = ['Residuo Competenza ' + (maxDispYr + 1) + '+', sumCompBeyondYear_(csv, maxDispYr), 'Totale Riconciliato', csv.totalComp, 'Diff vs DAL', round2_(csv.totalDal - csv.totalComp)];
    while (reconRow.length < nCols) reconRow.push('');
    const rows = buildStagBlock_('Mese (Competenza Pro-Rata)', 'Totale Anno (Competenza)', csv.compByYearMonth, yrs, '')
      .concat([reconRow])
      .concat(buildStagBlock_('Mese (DAL / Cassa Abb.)', 'Totale Anno (DAL)', csv.dalByYearMonth, yrs, 'Quota Media % (2022-2025)', model.seasonalityWeights, round4_(sumArr_(model.seasonalityWeights))));
    const prevCols = sh.getLastColumn();
    writeMatrixSmart_(sh, rows, nCols, function(s) {
      s.getRange(2, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00');
      s.getRange(15, 2).setNumberFormat('#,##0.00'); s.getRange(15, 4).setNumberFormat('#,##0.00'); s.getRange(15, 6).setNumberFormat('#,##0.00');
      s.getRange(17, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00'); s.getRange(17, nCols, 13, 1).setNumberFormat('0.00%');
    }, forceFormats || prevCols !== nCols, true);
    if (prevCols > nCols) sh.getRange(1, nCols + 1, Math.max(sh.getLastRow(), rows.length), prevCols - nCols).clearContent();
  }

  if (targets.ricaviStorici) {
    const sh = getSheetFlex_('RICAVI_STORICI', true);
    const yrs = [];
    for (let y = 2018; y <= maxDispYr; y++) yrs.push(y);
    const catYrs = [baseYear - 4, baseYear - 3, baseYear - 2, baseYear - 1, baseYear];
    const totBase = (csv.byYearStats[baseYear] || {}).dal || 0;
    const topList = (csv.topAbbYear[String(baseYear)] || []).slice(0, 12);
    const eb = csv.audit.expiryBuckets, actTot = csv.audit.activeValue || 0;
    const expRows = [
      ['Scaduti (data AL passata)', eb.expired || { count: 0, val: 0 }], ['<=30 gg', eb.le30],
      ['31-60 gg', eb.b31_60], ['61-90 gg', eb.b61_90], ['>90 gg', eb.gt90],
      ['Senza data fine', eb.noEndDate || { count: 0, val: 0 }]
    ];
    const rows = [['Abbonamento (Top ' + baseYear + ')','N_Contratti','Ricavi_EUR','Media_EUR','Quota % su Totale ' + baseYear,'','','']];
    topList.forEach(function(a) { rows.push([a.nome, a.count, a.sum, a.avg, totBase ? round4_(a.sum / totBase) : 0,'','','']); });
    rows.push(['Anno','N_Abb','Righe_Zero','Clienti_Unici','Ricavi_DAL','Ricavi_Competenza','Ticket_Medio','Ticket_Medio_Positivo']);
    yrs.forEach(function(y) {
      const st = csv.byYearStats[y] || { nAbb: 0, zeroRows: 0, clientiUnici: 0, dal: 0, comp: 0, ticketMedio: 0, ticketMedioPos: 0 };
      rows.push([y, st.nAbb, st.zeroRows, st.clientiUnici, st.dal, st.comp, st.ticketMedio, st.ticketMedioPos]);
    });
    rows.push(['Categoria'].concat(catYrs.map(String)).concat(['Quota % ' + baseYear, 'Var % ' + prevYear + '-' + baseYear]));
    CATEGORIE_ABB_ORDER.forEach(function(cat) {
      const m = csv.byCategoryYear[cat] || {}, vP = round2_(m[prevYear] || 0), vB = round2_(m[baseYear] || 0);
      rows.push([cat].concat(catYrs.map(function(cy) { return round2_(m[cy] || 0); })).concat([totBase ? round4_(vB / totBase) : 0, vP ? round4_(vB / vP - 1) : 0]));
    });
    rows.push(['Scadenza Contratti Attivi','N_Contratti','Valore_EUR','Quota % Valore','','','','']);
    expRows.forEach(function(b) { rows.push([b[0], b[1].count, b[1].val, actTot ? round4_(b[1].val / actTot) : 0,'','','','']); });

    writeMatrixSmart_(sh, rows, 8, function(s) {
      if (topList.length) { s.getRange(2, 3, topList.length, 2).setNumberFormat('#,##0.00'); s.getRange(2, 5, topList.length, 1).setNumberFormat('0.00%'); }
      const yS = 3 + topList.length, cS = yS + yrs.length + 1, eS = cS + CATEGORIE_ABB_ORDER.length + 1;
      s.getRange(yS, 5, yrs.length, 4).setNumberFormat('#,##0.00');
      s.getRange(cS, 2, CATEGORIE_ABB_ORDER.length, 5).setNumberFormat('#,##0.00');
      s.getRange(cS, 7, CATEGORIE_ABB_ORDER.length, 2).setNumberFormat('0.00%');
      s.getRange(eS, 3, expRows.length, 1).setNumberFormat('#,##0.00');
      s.getRange(eS, 4, expRows.length, 1).setNumberFormat('0.00%');
    }, forceFormats, true);
  }
}

function syncAllSummarySheets(targetYear, forceCsvRefresh) {
  const startMs = Date.now(), tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const csvRes = getCsvSummaryCached_(forceCsvRefresh === undefined ? true : !!forceCsvRefresh);
  const recurring = readRecurringCosts_(), movements = readCashMovements_(), projects = readProjects_(movements, tYear);
  const shRec = getSheetFlex_('RICORRENTI', false);
  if (shRec && shRec.getLastRow() >= 2) writeRecurringTotalsRowOnly_(shRec, recurring, true);
  const shProj = getSheetFlex_('PROGETTI', false);
  if (shProj && shProj.getLastRow() >= 2) refreshProjectRollupsSelective_(shProj, projects, null, true);
  const data = finalizeMutation_(tYear, {
    csvRes: csvRes, recurring: recurring, movements: movements, projects: projects, forceFormats: true,
    targets: { flusso: true, budget: true, kpi: true, stagionalita: true, ricaviStorici: true }
  }, true, startMs, false);
  return { ok: true, updatedAt: data.meta.generatedAt, data: data };
}
