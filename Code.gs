/**
 * ============================================================================
 * DASHBOARD ECONOMICO-FINANZIARIA PALESTRA — BACKEND GOOGLE APPS SCRIPT
 * ============================================================================
 * Sincronizzazione bidirezionale tra la Web App e il Google Sheet database:
 *   - Import CSV            (export gestionale lista-abbonamenti-*.csv)
 *   - Movimenti Cassa       (entrate/uscite reali e previste, link a progetti/ricorrenti)
 *   - Costi Ricorrenti      (riga 2 = totali, righe 3+ = voci ricorrenti)
 *   - Progetti              (riga 2 = totali, righe 3+ = progetti con P&L)
 *   - Dashboard KPI         (parametri configurabili + audit + riepilogo KPI)
 *   - Budget 2027           (budget previsionale anno successivo con stagionalità)
 *   - Flusso Cassa CE       (mensile 2025-2027: Cassa vs Competenza Pro-Rata)
 *   - Matrice Stagionalità  (mese x anno 2018-2027, DAL e Competenza)
 *   - Ricavi Storici CSV    (riepilogo annuale, categorie, top abbonamenti, scadenze)
 *
 * Nota locale: forza Europe/Rome per evitare slittamenti UTC sulle date.
 * Nota CSV: l'importer integrato nella Web App scrive VALORE come numero puro
 *           (formato 0.00), evitando la corruzione "PT120H00M00.000S" causata
 *           dal caricamento manuale con separatore decimale italiano.
 */

const DASH_CONFIG = {
  TIMEZONE: 'Europe/Rome',
  CACHE_KEY_PREFIX: 'gym_dash_v1_',
  CACHE_TTL_SEC: 300, // 5 minuti (invalidata automaticamente a ogni modifica)
  DEFAULT_TAX_RATE: 0.24,
  DEFAULT_GROWTH_RATE: 0.10,
  DEFAULT_MIN_CASH_ALERT: 5000,
  DEFAULT_STARTING_CASH: 0,
  SEASONALITY_YEARS: [2022, 2023, 2024, 2025],
  DEFAULT_TARGET_YEAR: 2027,
  DEFAULT_BASE_YEAR: 2026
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

const MESI_IT = [
  'Gennaio', 'Febbraio', 'Marzo', 'Aprile', 'Maggio', 'Giugno',
  'Luglio', 'Agosto', 'Settembre', 'Ottobre', 'Novembre', 'Dicembre'
];

const MESI_BREVE_IT = [
  'Gen', 'Feb', 'Mar', 'Apr', 'Mag', 'Giu',
  'Lug', 'Ago', 'Set', 'Ott', 'Nov', 'Dic'
];

const CATEGORIE_ABB_ORDER = [
  'Trimestrale',
  'Ingressi / Drop-in',
  'Mensile',
  'Annuale',
  'Semestrale',
  'Personal Trainer',
  'Altro / Programmi'
];

/* ============================================================================
 * 1. ENTRY POINT WEB APP & MENU GOOGLE SHEETS
 * ============================================================================ */

function doGet(e) {
  const tmpl = HtmlService.createTemplateFromFile('Index');
  return tmpl.evaluate()
    .setTitle('Dashboard Economico-Finanziaria Palestra')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1.0')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.DEFAULT);
}

function onOpen() {
  SpreadsheetApp.getUi()
    .createMenu('📊 Dashboard Palestra')
    .addItem('Ricalcola tutti i fogli riepilogo', 'syncAllSummarySheets')
    .addItem('Svuota cache dashboard', 'clearDashboardCache')
    .addSeparator()
    .addItem('Apri link Web App (istruzioni)', 'showWebAppHelp_')
    .addToUi();
}

/**
 * Trigger installabile o semplice: invalida la cache quando l'utente modifica
 * manualmente i fogli database in Google Sheets.
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    const sheetName = normalizeKey_(e.range.getSheet().getName());
    const watched = [
      'importcsv', 'movimenticassa', 'costiricorrenti',
      'progetti', 'dashboardkpi', 'budget2027'
    ];
    if (watched.indexOf(sheetName) !== -1) {
      clearDashboardCache();
    }
  } catch (err) {
    // non bloccare l'editing manuale nel foglio
  }
}

function autorizzaERicalcola() {
  return syncAllSummarySheets();
}

function showWebAppHelp_() {
  const url = ScriptApp.getService().getUrl();
  const msg = url
    ? 'URL Web App attiva:\n' + url
    : 'La Web App non è ancora stata distribuita.\nVai su Estensioni → Apps Script → Distribuisci → Nuova distribuzione → App web.';
  SpreadsheetApp.getUi().alert('Dashboard Palestra', msg, SpreadsheetApp.getUi().ButtonSet.OK);
}

/* ============================================================================
 * 2. UTILITÀ DI NORMALIZZAZIONE, PARSING E ACCESSO AI FOGLI
 * ============================================================================ */

function normalizeKey_(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}

let _SS_CACHE = null;
let _SHEETS_MAP_CACHE = null;

function getSpreadsheet_() {
  if (!_SS_CACHE) _SS_CACHE = SpreadsheetApp.getActiveSpreadsheet();
  return _SS_CACHE;
}

function getSheetFlex_(aliasKey, createIfMissing) {
  const ss = getSpreadsheet_();
  if (!_SHEETS_MAP_CACHE) {
    _SHEETS_MAP_CACHE = {};
    const sheets = ss.getSheets();
    for (let i = 0; i < sheets.length; i++) {
      _SHEETS_MAP_CACHE[normalizeKey_(sheets[i].getName())] = sheets[i];
    }
  }
  const aliases = SHEET_ALIASES[aliasKey] || [aliasKey];
  for (let i = 0; i < aliases.length; i++) {
    const key = normalizeKey_(aliases[i]);
    if (_SHEETS_MAP_CACHE[key]) return _SHEETS_MAP_CACHE[key];
  }
  if (createIfMissing) {
    const sh = ss.insertSheet(aliases[0]);
    _SHEETS_MAP_CACHE[normalizeKey_(aliases[0])] = sh;
    return sh;
  }
  return null;
}

function formatIsoDate_(d) {
  if (!d) return '';
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  return y + '-' + (m < 10 ? '0' + m : m) + '-' + (day < 10 ? '0' + day : day);
}

function clearDashboardCache() {
  try {
    const cache = CacheService.getScriptCache();
    const keys = [];
    for (let y = 2024; y <= 2030; y++) {
      keys.push(DASH_CONFIG.CACHE_KEY_PREFIX + 'payload_' + y);
    }
    keys.push(DASH_CONFIG.CACHE_KEY_PREFIX + 'payload_default');
    cache.removeAll(keys);
  } catch (e) {}
  return { ok: true };
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4_(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

/**
 * Converte stringhe numeriche IT/US o percentuali in float.
 * Se rileva una durata corrotta (Date anno <= 1900, "PT120H...", "HH:MM:SS"),
 * restituisce { val: NaN, isCorruptedDuration: true }.
 */
function parseSmartNumber_(raw, isPercent) {
  if (raw === null || raw === undefined || raw === '') {
    return { val: 0, isCorruptedDuration: false };
  }
  if (Object.prototype.toString.call(raw) === '[object Date]') {
    // Google Sheets memorizza le durate/orari come Date (1899-12-30 o 1899-12-31)
    if (raw.getFullYear() <= 1900) {
      return { val: NaN, isCorruptedDuration: true };
    }
    return { val: NaN, isCorruptedDuration: false };
  }
  if (typeof raw === 'number') {
    return { val: isNaN(raw) ? 0 : raw, isCorruptedDuration: false };
  }
  const s = String(raw).trim();
  if (!s) return { val: 0, isCorruptedDuration: false };
  if (/^PT\d+H/i.test(s) || /^\d{1,4}:\d{2}(:\d{2})?$/.test(s)) {
    return { val: NaN, isCorruptedDuration: true };
  }
  let clean = s.replace(/€|\s/g, '').replace('%', '');
  // Gestione separatori IT (1.234,56) vs US (1,234.56 o 1234.56)
  if (clean.indexOf(',') !== -1 && clean.indexOf('.') !== -1) {
    if (clean.lastIndexOf(',') > clean.lastIndexOf('.')) {
      clean = clean.replace(/\./g, '').replace(',', '.');
    } else {
      clean = clean.replace(/,/g, '');
    }
  } else if (clean.indexOf(',') !== -1) {
    clean = clean.replace(',', '.');
  }
  const n = parseFloat(clean);
  if (isNaN(n)) return { val: 0, isCorruptedDuration: false };
  if (isPercent && (s.indexOf('%') !== -1 || Math.abs(n) > 1)) {
    return { val: n / 100, isCorruptedDuration: false };
  }
  return { val: n, isCorruptedDuration: false };
}

function parseNumber_(raw) {
  const res = parseSmartNumber_(raw, false);
  return isNaN(res.val) ? 0 : res.val;
}

function parsePercent_(raw, fallback) {
  if (raw === null || raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') {
    return Math.abs(raw) > 1 ? raw / 100 : raw;
  }
  const res = parseSmartNumber_(raw, true);
  return isNaN(res.val) ? fallback : res.val;
}

function isTruthyFlag_(raw) {
  if (raw === true || raw === 1) return true;
  const s = normalizeKey_(raw);
  return s === 'si' || s === 'yes' || s === 'true' || s === '1' || s === 'attivo' || s === 'x';
}

/**
 * Restituisce un oggetto Date a mezzanotte locale (senza problemi di timezone)
 * oppure null se non valida.
 */
function parseDateSafe_(raw) {
  if (!raw && raw !== 0) return null;
  if (Object.prototype.toString.call(raw) === '[object Date]') {
    if (isNaN(raw.getTime()) || raw.getFullYear() <= 1900) return null;
    return new Date(raw.getFullYear(), raw.getMonth(), raw.getDate());
  }
  const s = String(raw).trim();
  if (!s) return null;
  // yyyy-mm-dd o yyyy/mm/dd
  let m = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // dd-mm-yyyy o dd/mm/yyyy
  m = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
  if (m) return new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1]));
  const parsed = new Date(s);
  if (!isNaN(parsed.getTime()) && parsed.getFullYear() > 1900) {
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate());
  }
  return null;
}

function daysBetweenInclusive_(d0, d1) {
  const utc0 = Date.UTC(d0.getFullYear(), d0.getMonth(), d0.getDate());
  const utc1 = Date.UTC(d1.getFullYear(), d1.getMonth(), d1.getDate());
  return Math.floor((utc1 - utc0) / 86400000) + 1;
}

function classifyAbbonamento_(nome) {
  const s = String(nome || '').toLowerCase();
  if (s.indexOf('pt ') !== -1 || s.indexOf('personal trainer') !== -1) return 'Personal Trainer';
  if (s.indexOf('annuale') !== -1) return 'Annuale';
  if (s.indexOf('semestrale') !== -1) return 'Semestrale';
  if (s.indexOf('trimestrale') !== -1) return 'Trimestrale';
  if (s.indexOf('mensile') !== -1) return 'Mensile';
  if (s.indexOf('ingressi') !== -1 || s.indexOf('drop in') !== -1 || s.indexOf('dropin') !== -1 || s.indexOf('drop-in') !== -1) {
    return 'Ingressi / Drop-in';
  }
  return 'Altro / Programmi';
}

/* ============================================================================
 * 3. LETTURA PARAMETRI & FOGLI DATABASE
 * ============================================================================ */

function readConfigParams_() {
  const params = {
    cassaIniziale: DASH_CONFIG.DEFAULT_STARTING_CASH,
    crescitaBudgetPct: DASH_CONFIG.DEFAULT_GROWTH_RATE,
    aliquotaFiscalePct: DASH_CONFIG.DEFAULT_TAX_RATE,
    sogliaCassaMinima: DASH_CONFIG.DEFAULT_MIN_CASH_ALERT
  };
  const sh = getSheetFlex_('KPI', false);
  if (!sh) return params;
  const vals = sh.getDataRange().getValues();
  for (let i = 0; i < Math.min(vals.length, 20); i++) {
    const label = normalizeKey_(vals[i][0]);
    if (label.indexOf('cassainiziale') !== -1) {
      params.cassaIniziale = parseNumber_(vals[i][1]);
    } else if (label.indexOf('crescitaricavibudget') !== -1) {
      params.crescitaBudgetPct = parsePercent_(vals[i][1], DASH_CONFIG.DEFAULT_GROWTH_RATE);
    } else if (label.indexOf('aliquotafiscale') !== -1) {
      params.aliquotaFiscalePct = parsePercent_(vals[i][1], DASH_CONFIG.DEFAULT_TAX_RATE);
    } else if (label.indexOf('sogliaalertcassa') !== -1) {
      params.sogliaCassaMinima = parseNumber_(vals[i][1]);
    }
  }
  return params;
}

/**
 * Calcola i 12 importi mensili (array di 12 float) per un costo ricorrente.
 */
function computeRecurringMonthlySchedule_(importo, frequenza, meseInizio, attivo) {
  const months = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  if (!attivo || !importo) return months;
  const amt = Number(importo) || 0;
  const start = Math.max(1, Math.min(12, parseInt(meseInizio, 10) || 1));
  const f = normalizeKey_(frequenza);

  if (f.indexOf('mens') !== -1) {
    for (let m = start; m <= 12; m++) months[m - 1] = amt;
  } else if (f.indexOf('bimes') !== -1) {
    for (let m = start; m <= 12; m += 2) months[m - 1] = amt;
  } else if (f.indexOf('trimes') !== -1) {
    for (let m = start; m <= 12; m += 3) months[m - 1] = amt;
  } else if (f.indexOf('semes') !== -1) {
    for (let m = start; m <= 12; m += 6) months[m - 1] = amt;
  } else if (f.indexOf('ann') !== -1 || f.indexOf('unatantum') !== -1 || f.indexOf('spot') !== -1) {
    months[start - 1] = amt;
  } else {
    // Fallback mensile
    for (let m = start; m <= 12; m++) months[m - 1] = amt;
  }
  return months.map(round2_);
}

function readRecurringCosts_() {
  const sh = getSheetFlex_('RICORRENTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return [];
  const data = sh.getRange(3, 1, lastRow - 2, 24).getValues();
  const list = [];

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const idRaw = r[0];
    const voce = String(r[1] || '').trim();
    if (!idRaw && !voce) continue;
    const attivo = isTruthyFlag_(r[8]);
    const importo = parseNumber_(r[4]);
    const freq = String(r[5] || 'Mensile').trim() || 'Mensile';
    const meseInizio = Math.max(1, Math.min(12, parseInt(r[6], 10) || 1));
    const schedule = computeRecurringMonthlySchedule_(importo, freq, meseInizio, attivo);
    const annuo = round2_(schedule.reduce(function(a, b) { return a + b; }, 0));
    const equivMensile = round2_(annuo / 12);

    list.push({
      rowIndex: i + 3,
      id: idRaw !== '' ? Number(idRaw) : (i + 1),
      voce: voce,
      categoria: String(r[2] || 'Altro').trim(),
      fornitore: String(r[3] || '').trim(),
      importo: round2_(importo),
      frequenza: freq,
      meseInizio: meseInizio,
      giornoAddebito: r[7] !== '' ? (parseInt(r[7], 10) || 1) : 1,
      attivo: attivo,
      equivMensile: equivMensile,
      impattoAnnuo: annuo,
      note: String(r[11] || '').trim(),
      mesi: schedule
    });
  }
  return list;
}

function readCashMovements_() {
  const sh = getSheetFlex_('MOVIMENTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  const data = sh.getRange(2, 1, lastRow - 1, 14).getValues();
  const list = [];

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    if (!r[0] && !r[1] && !r[6] && !r[9]) continue;
    const dt = parseDateSafe_(r[1]);
    const anno = dt ? dt.getFullYear() : (parseInt(r[2], 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR);
    const mese = dt ? (dt.getMonth() + 1) : (parseInt(r[3], 10) || 1);
    const tipoRaw = normalizeKey_(r[4]);
    const tipo = tipoRaw.indexOf('usc') !== -1 ? 'Uscita' : 'Entrata';

    list.push({
      rowIndex: i + 2,
      id: r[0] !== '' ? Number(r[0]) : (i + 1),
      data: dt ? formatIsoDate_(dt) : String(r[1] || ''),
      anno: anno,
      mese: mese,
      tipo: tipo,
      categoria: String(r[5] || '').trim(),
      descrizione: String(r[6] || '').trim(),
      controparte: String(r[7] || '').trim(),
      idProgetto: r[8] !== '' && r[8] !== null ? String(r[8]).trim() : '',
      importo: round2_(Math.abs(parseNumber_(r[9]))),
      metodoPagamento: String(r[10] || '').trim(),
      statoPagamento: String(r[11] || 'Pagato').trim() || 'Pagato',
      ricorrenteRef: r[12] !== '' && r[12] !== null ? String(r[12]).trim() : '',
      note: String(r[13] || '').trim()
    });
  }
  // Ordina per data desc, poi ID desc
  list.sort(function(a, b) {
    if (a.data !== b.data) return b.data.localeCompare(a.data);
    return b.id - a.id;
  });
  return list;
}

function readProjects_(movements) {
  const sh = getSheetFlex_('PROGETTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return [];
  const data = sh.getRange(3, 1, lastRow - 2, 16).getValues();
  const list = [];

  // Raggruppa movimenti reali per ID_Progetto
  const movByProj = {};
  (movements || []).forEach(function(m) {
    if (!m.idProgetto) return;
    if (!movByProj[m.idProgetto]) movByProj[m.idProgetto] = { ent: 0, usc: 0, items: [] };
    if (m.tipo === 'Entrata') movByProj[m.idProgetto].ent += m.importo;
    else movByProj[m.idProgetto].usc += m.importo;
    movByProj[m.idProgetto].items.push(m);
  });

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const idRaw = r[0];
    const nome = String(r[1] || '').trim();
    if (!idRaw && !nome) continue;
    const idStr = String(idRaw !== '' ? idRaw : (i + 1)).trim();
    const dInizio = parseDateSafe_(r[4]);
    const dFine = parseDateSafe_(r[5]);
    const budEnt = round2_(parseNumber_(r[7]));
    const budSpe = round2_(parseNumber_(r[8]));
    const saldoPrev = round2_(budEnt - budSpe);

    const real = movByProj[idStr] || { ent: 0, usc: 0, items: [] };
    const entReali = round2_(real.ent);
    const speReali = round2_(real.usc);
    const saldoReale = round2_(entReali - speReali);
    const scostamento = round2_(saldoReale - saldoPrev);

    let esito = 'In Pareggio';
    if (saldoReale > 0.005) esito = (saldoReale >= saldoPrev ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)');
    else if (saldoReale < -0.005) esito = 'Negativo / Deficit';
    else if (saldoPrev > 0) esito = 'In Corso (Sotto Budget)';

    list.push({
      rowIndex: i + 3,
      id: idStr,
      nome: nome,
      responsabile: String(r[2] || '').trim(),
      stato: String(r[3] || 'In Corso').trim() || 'In Corso',
      dataInizio: dInizio ? formatIsoDate_(dInizio) : '',
      dataFine: dFine ? formatIsoDate_(dFine) : '',
      meseImputazione: Math.max(1, Math.min(12, parseInt(r[6], 10) || (dInizio ? dInizio.getMonth() + 1 : 1))),
      annoBudget: dInizio ? dInizio.getFullYear() : DASH_CONFIG.DEFAULT_TARGET_YEAR,
      budgetEntrate: budEnt,
      budgetSpese: budSpe,
      saldoPrevisto: saldoPrev,
      entrateReali: entReali,
      speseReali: speReali,
      saldoReale: saldoReale,
      scostamento: scostamento,
      esito: esito,
      note: String(r[15] || '').trim(),
      movimentiCount: real.items.length
    });
  }
  return list;
}

/* ============================================================================
 * 4. MOTORE DI ANALISI IMPORT CSV (DAL, COMPETENZA PRO-RATA, AUDIT)
 * ============================================================================ */

function analyzeImportCsv_() {
  const sh = getSheetFlex_('IMPORT_CSV', false);
  const empty = {
    totalRows: 0,
    corruptedDurationCount: 0,
    corruptedSample: [],
    totalDal: 0,
    totalComp: 0,
    minYear: 2018,
    maxYear: 2027,
    years: [],
    dalByYearMonth: {},   // { "2026": [m1..m12] }
    compByYearMonth: {},  // { "2026": [m1..m12] }
    compBeyond2027: 0,
    byYearStats: {},      // { "2026": { nAbb, zeroRows, clientiUnici, dal, comp } }
    byCategoryYear: {},   // { "Trimestrale": { "2025": x, "2026": y } }
    topAbbYear: {},       // { "2026": [ { nome, count, sum, avg } ] }
    audit: {
      duplicateCount: 0,
      duplicateSum: 0,
      duplicateByYear: {},
      zeroCount: 0,
      zeroTopAbb: [],
      futureCount: 0,
      futureSum: 0,
      futureItems: [],
      beyond2027Items: [],
      activeCount: 0,
      activeUniqueClients: 0,
      activeValue: 0,
      activeByCategory: [],
      expiryBuckets: { le30: { count: 0, val: 0 }, b31_60: { count: 0, val: 0 }, b61_90: { count: 0, val: 0 }, gt90: { count: 0, val: 0 } },
      refDate: formatIsoDate_(new Date())
    }
  };
  if (!sh || sh.getLastRow() < 2) return empty;

  const numRows = sh.getLastRow() - 1;
  const numCols = Math.min(sh.getLastColumn(), 18);
  const values = sh.getRange(2, 1, numRows, numCols).getValues();
  const headers = sh.getRange(1, 1, 1, numCols).getValues()[0].map(normalizeKey_);

  // Mappa indici colonne dinamicamente (fallback posizionale standard App Palestre)
  const idx = {
    nome: findCol_(headers, ['nome'], 0),
    cognome: findCol_(headers, ['cognome'], 1),
    email: findCol_(headers, ['email'], 3),
    abb: findCol_(headers, ['abbonamento'], 8),
    dal: findCol_(headers, ['dal'], 9),
    al: findCol_(headers, ['al'], 10),
    stato: findCol_(headers, ['stato'], 11),
    terminato: findCol_(headers, ['terminato'], 15),
    valore: findCol_(headers, ['valore'], 17)
  };

  // Determina data di riferimento: max(oggi, data più recente nel nome/uso -> usiamo oggi Europe/Rome)
  const now = new Date();
  const refDate = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const refIso = formatIsoDate_(refDate);

  const dalYM = {};
  const compYM = {};
  const yrStats = {};
  const clientSetsByYr = {};
  const catYr = {};
  const abbByYr = {};
  const zeroAbbCount = {};
  const seenExact = {};
  const dupByYr = {};
  const activeClients = {};
  const activeCat = {};
  const expiry = {
    le30: { count: 0, val: 0 },
    b31_60: { count: 0, val: 0 },
    b61_90: { count: 0, val: 0 },
    gt90: { count: 0, val: 0 }
  };

  let totalDal = 0;
  let totalComp = 0;
  let compBeyond2027 = 0;
  let corruptedCount = 0;
  const corruptedSample = [];
  let dupCount = 0;
  let dupSum = 0;
  let zeroCount = 0;
  let futureCount = 0;
  let futureSum = 0;
  const futureItems = [];
  const beyond2027Items = [];
  let activeCount = 0;
  let activeValue = 0;
  let minY = 9999;
  let maxY = 0;

  function ensureArr_(obj, yr) {
    const k = String(yr);
    if (!obj[k]) obj[k] = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
    return obj[k];
  }

  for (let i = 0; i < values.length; i++) {
    const r = values[i];
    const nome = String(r[idx.nome] || '').trim();
    const cognome = String(r[idx.cognome] || '').trim();
    const email = String(r[idx.email] || '').trim().toLowerCase();
    const abb = String(r[idx.abb] || '').trim();
    const d0 = parseDateSafe_(r[idx.dal]);
    const d1 = parseDateSafe_(r[idx.al]);
    if (!d0 && !abb && !nome) continue;

    const stato = normalizeKey_(r[idx.stato]);
    const terminato = normalizeKey_(r[idx.terminato]);
    const valParsed = parseSmartNumber_(r[idx.valore], false);
    let val = valParsed.val;

    if (valParsed.isCorruptedDuration) {
      corruptedCount++;
      if (corruptedSample.length < 5) {
        corruptedSample.push({
          row: i + 2,
          abb: abb,
          raw: String(r[idx.valore])
        });
      }
      // Prova a stimare ore:minuti solo per evitare NaN, ma segnala errore critico
      if (Object.prototype.toString.call(r[idx.valore]) === '[object Date]') {
        const dtDur = r[idx.valore];
        // Non affidabile per decimali >=.60 -> segnala comunque come corrotto
        const hrs = (dtDur.getDate() - 30) * 24 + dtDur.getHours();
        const mins = dtDur.getMinutes();
        val = Math.max(0, hrs + mins / 100);
      } else {
        val = 0;
      }
    }
    if (isNaN(val)) val = 0;

    const d0Iso = d0 ? formatIsoDate_(d0) : '';
    const d1Iso = d1 ? formatIsoDate_(d1) : '';
    const yr = d0 ? d0.getFullYear() : 0;
    const m0 = d0 ? d0.getMonth() : 0;
    const cat = classifyAbbonamento_(abb);

    // Audit duplicati esatti (chiave: riga intera concatenata)
    const exactKey = nome + '|' + cognome + '|' + email + '|' + abb + '|' + d0Iso + '|' + d1Iso + '|' + round2_(val);
    if (seenExact[exactKey]) {
      dupCount++;
      dupSum += val;
      if (yr) dupByYr[yr] = round2_((dupByYr[yr] || 0) + val);
    } else {
      seenExact[exactKey] = true;
    }

    if (val === 0) {
      zeroCount++;
      if (abb) zeroAbbCount[abb] = (zeroAbbCount[abb] || 0) + 1;
    }

    if (d0 && d0 > refDate) {
      futureCount++;
      futureSum += val;
      if (futureItems.length < 20) {
        futureItems.push({ cliente: nome + ' ' + cognome, abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
      }
    }

    if (d1 && d1.getFullYear() > 2027) {
      beyond2027Items.push({ cliente: nome + ' ' + cognome, abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
    }

    // Attivi non terminati
    if (stato === 'attivo' && terminato === 'nonterminato') {
      activeCount++;
      activeValue += val;
      const cKey = email || (nome.toLowerCase() + '|' + cognome.toLowerCase());
      activeClients[cKey] = true;
      if (!activeCat[cat]) activeCat[cat] = { cat: cat, count: 0, val: 0 };
      activeCat[cat].count++;
      activeCat[cat].val += val;

      if (d1) {
        const diffDays = Math.floor((Date.UTC(d1.getFullYear(), d1.getMonth(), d1.getDate()) -
          Date.UTC(refDate.getFullYear(), refDate.getMonth(), refDate.getDate())) / 86400000);
        if (diffDays <= 30) { expiry.le30.count++; expiry.le30.val += val; }
        else if (diffDays <= 60) { expiry.b31_60.count++; expiry.b31_60.val += val; }
        else if (diffDays <= 90) { expiry.b61_90.count++; expiry.b61_90.val += val; }
        else { expiry.gt90.count++; expiry.gt90.val += val; }
      }
    }

    if (!d0) continue;
    if (yr < minY) minY = yr;
    if (yr > maxY) maxY = yr;

    // Aggregazioni DAL
    ensureArr_(dalYM, yr)[m0] += val;
    totalDal += val;

    if (!yrStats[yr]) {
      yrStats[yr] = { anno: yr, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
      clientSetsByYr[yr] = {};
    }
    yrStats[yr].nAbb++;
    if (val === 0) yrStats[yr].zeroRows++;
    else { yrStats[yr].posCount++; yrStats[yr].posSum += val; }
    yrStats[yr].dal += val;
    const ck = email || (nome.toLowerCase() + '|' + cognome.toLowerCase());
    clientSetsByYr[yr][ck] = true;

    if (!catYr[cat]) catYr[cat] = {};
    catYr[cat][yr] = (catYr[cat][yr] || 0) + val;

    if (!abbByYr[yr]) abbByYr[yr] = {};
    if (!abbByYr[yr][abb]) abbByYr[yr][abb] = { nome: abb, count: 0, sum: 0 };
    abbByYr[yr][abb].count++;
    abbByYr[yr][abb].sum += val;

    // Pro-rata competenza DAL–AL
    if (val !== 0) {
      if (!d1 || d1 < d0) {
        ensureArr_(compYM, yr)[m0] += val;
        totalComp += val;
        if (yr > 2027) compBeyond2027 += val;
      } else {
        const totalDays = daysBetweenInclusive_(d0, d1);
        const daily = val / totalDays;
        let cy = d0.getFullYear();
        let cm = d0.getMonth();
        const ey = d1.getFullYear();
        const em = d1.getMonth();
        while (cy < ey || (cy === ey && cm <= em)) {
          const mStart = new Date(cy, cm, 1);
          const mEnd = new Date(cy, cm + 1, 0);
          const segStart = d0 > mStart ? d0 : mStart;
          const segEnd = d1 < mEnd ? d1 : mEnd;
          const days = daysBetweenInclusive_(segStart, segEnd);
          const portion = daily * days;
          ensureArr_(compYM, cy)[cm] += portion;
          totalComp += portion;
          if (cy > 2027) compBeyond2027 += portion;
          if (cy > maxY) maxY = cy;
          cm++;
          if (cm > 11) { cm = 0; cy++; }
        }
      }
    }
  }

  // Finalizza annuali (DAL + Comp + clienti unici + ticket medio)
  const years = [];
  if (minY <= maxY) {
    for (let y = minY; y <= Math.min(maxY, 2028); y++) {
      years.push(y);
      if (!yrStats[y]) {
        yrStats[y] = { anno: y, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
        clientSetsByYr[y] = {};
      }
      const cArr = compYM[String(y)] || [0,0,0,0,0,0,0,0,0,0,0,0];
      yrStats[y].comp = round2_(cArr.reduce(function(a, b) { return a + b; }, 0));
      yrStats[y].dal = round2_(yrStats[y].dal);
      yrStats[y].clientiUnici = Object.keys(clientSetsByYr[y]).length;
      yrStats[y].ticketMedio = yrStats[y].nAbb ? round2_(yrStats[y].dal / yrStats[y].nAbb) : 0;
      yrStats[y].ticketMedioPos = yrStats[y].posCount ? round2_(yrStats[y].posSum / yrStats[y].posCount) : 0;
    }
  }

  // Top abbonamenti per anno (primi 15)
  const topAbbYear = {};
  Object.keys(abbByYr).forEach(function(yk) {
    const arr = Object.keys(abbByYr[yk]).map(function(k) {
      const o = abbByYr[yk][k];
      return { nome: o.nome, count: o.count, sum: round2_(o.sum), avg: o.count ? round2_(o.sum / o.count) : 0 };
    });
    arr.sort(function(a, b) { return b.sum - a.sum; });
    topAbbYear[yk] = arr.slice(0, 15);
  });

  // Top righe €0
  const zeroTopAbb = Object.keys(zeroAbbCount).map(function(k) {
    return { nome: k, count: zeroAbbCount[k] };
  }).sort(function(a, b) { return b.count - a.count; }).slice(0, 8);

  // Categorie attive array
  const activeByCategory = Object.keys(activeCat).map(function(k) {
    return { cat: k, count: activeCat[k].count, val: round2_(activeCat[k].val) };
  }).sort(function(a, b) { return b.val - a.val; });

  // Arrotonda matrici mensili
  Object.keys(dalYM).forEach(function(k) { dalYM[k] = dalYM[k].map(round2_); });
  Object.keys(compYM).forEach(function(k) { compYM[k] = compYM[k].map(round2_); });

  return {
    totalRows: values.length,
    corruptedDurationCount: corruptedCount,
    corruptedSample: corruptedSample,
    totalDal: round2_(totalDal),
    totalComp: round2_(totalComp),
    minYear: minY <= maxY ? minY : 2018,
    maxYear: maxY || 2027,
    years: years,
    dalByYearMonth: dalYM,
    compByYearMonth: compYM,
    compBeyond2027: round2_(compBeyond2027),
    byYearStats: yrStats,
    byCategoryYear: catYr,
    topAbbYear: topAbbYear,
    audit: {
      duplicateCount: dupCount,
      duplicateSum: round2_(dupSum),
      duplicateByYear: dupByYr,
      zeroCount: zeroCount,
      zeroTopAbb: zeroTopAbb,
      futureCount: futureCount,
      futureSum: round2_(futureSum),
      futureItems: futureItems,
      beyond2027Items: beyond2027Items,
      activeCount: activeCount,
      activeUniqueClients: Object.keys(activeClients).length,
      activeValue: round2_(activeValue),
      activeByCategory: activeByCategory,
      expiryBuckets: {
        le30: { count: expiry.le30.count, val: round2_(expiry.le30.val) },
        b31_60: { count: expiry.b31_60.count, val: round2_(expiry.b31_60.val) },
        b61_90: { count: expiry.b61_90.count, val: round2_(expiry.b61_90.val) },
        gt90: { count: expiry.gt90.count, val: round2_(expiry.gt90.val) }
      },
      refDate: refIso
    }
  };
}

function findCol_(headers, candidates, fallbackIdx) {
  for (let i = 0; i < candidates.length; i++) {
    const pos = headers.indexOf(normalizeKey_(candidates[i]));
    if (pos !== -1) return pos;
  }
  return fallbackIdx;
}

/* ============================================================================
 * 5. CALCOLO STAGIONALITÀ, FLUSSO CASSA & BUDGET ANNO SUCCESSIVO
 * ============================================================================ */

function computeSeasonality_(csv) {
  const weights = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let validYears = 0;
  DASH_CONFIG.SEASONALITY_YEARS.forEach(function(yr) {
    const arr = csv.dalByYearMonth[String(yr)];
    if (!arr) return;
    const sum = arr.reduce(function(a, b) { return a + b; }, 0);
    if (sum <= 0) return;
    validYears++;
    for (let m = 0; m < 12; m++) {
      weights[m] += arr[m] / sum;
    }
  });
  if (validYears === 0) {
    return weights.map(function() { return 1 / 12; });
  }
  return weights.map(function(w) { return w / validYears; });
}

function buildFinancialModel_(csv, params, recurring, movements, projects, targetYear) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1;
  const weights = computeSeasonality_(csv);

  // Calcola somma costi ricorrenti attivi mensili (12 elementi)
  const recMonthly = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  recurring.forEach(function(c) {
    if (!c.attivo) return;
    for (let m = 0; m < 12; m++) recMonthly[m] += c.mesi[m];
  });
  const recMonthlyR = recMonthly.map(round2_);
  const recAnnualTotal = round2_(recMonthlyR.reduce(function(a, b) { return a + b; }, 0));

  // Raggruppa movimenti manuali per anno-mese (escludendo quelli duplicati con ricorrenti se già conteggiati? No: i movimenti reali sostituiscono la previsione nel consuntivo!)
  const movByYM = {};
  movements.forEach(function(m) {
    const k = m.anno + '-' + m.mese;
    if (!movByYM[k]) movByYM[k] = { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
    if (m.tipo === 'Entrata') {
      movByYM[k].ent += m.importo;
      if (!m.idProgetto) movByYM[k].entNonProj += m.importo;
    } else {
      movByYM[k].usc += m.importo;
      if (m.ricorrenteRef) movByYM[k].uscRic += m.importo;
      else {
        movByYM[k].uscNonRic += m.importo;
        if (!m.idProgetto) movByYM[k].uscNonProj += m.importo;
      }
    }
  });

  // Budget progetti imputati per mese/anno
  const projBudByYM = {};
  projects.forEach(function(p) {
    const py = p.annoBudget || tYear;
    const pm = p.meseImputazione || 1;
    const k = py + '-' + pm;
    if (!projBudByYM[k]) projBudByYM[k] = { ent: 0, spe: 0 };
    projBudByYM[k].ent += p.budgetEntrate;
    projBudByYM[k].spe += p.budgetSpese;
  });

  // Run-Rate stagionalizzato dell'anno base (es. 2026: Gen-Nov + quota Dic)
  const baseArr = csv.dalByYearMonth[String(baseYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  const baseJanNov = baseArr.slice(0, 11).reduce(function(a, b) { return a + b; }, 0);
  const baseFullYear = baseArr.reduce(function(a, b) { return a + b; }, 0);
  const decWeight = weights[11] > 0 && weights[11] < 0.9 ? weights[11] : (1 / 12);
  // Se l'anno base non ha ancora finito dicembre (come 2026 al 24/12), usa run-rate stagionalizzato;
  // se l'actual pieno è già più alto, usa il maggiore!
  const runRateStag = round2_(Math.max(baseFullYear, baseJanNov / (1 - decWeight)));

  // Budget ricavi anno target (DAL)
  const budgetRicaviTotal = round2_(runRateStag * (1 + params.crescitaBudgetPct));
  const dalTargetArr = csv.dalByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  const compTargetArr = csv.compByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];

  // Costruisci serie Flusso Cassa & CE mensile 2025 -> tYear
  const flowYears = [];
  for (let y = 2025; y <= tYear; y++) flowYears.push(y);

  const flowRows = [];
  let cassaCum = params.cassaIniziale;
  let cassaFineBaseYear = params.cassaIniziale;

  flowYears.forEach(function(yr) {
    const isBudgetYear = (yr >= tYear);
    const dalArr = csv.dalByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];
    const compArr = csv.compByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];

    for (let m = 1; m <= 12; m++) {
      const ymKey = yr + '-' + m;
      const mov = movByYM[ymKey] || { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
      const pb = projBudByYM[ymKey] || { ent: 0, spe: 0 };

      const ricDal = round2_(dalArr[m - 1] || 0);
      const ricComp = round2_(compArr[m - 1] || 0);
      const altreEntManuali = round2_(mov.ent);

      // Coerenza cassa: per gli anni storici/corrente (consuntivo) mostra i ricavi DAL + entrate manuali reali.
      // Per i costi ricorrenti: se ci sono già movimenti reali collegati a ricorrenti in quel mese,
      // evitiamo il doppio conteggio sottraendo solo il residuo non registrato nei movimenti.
      const recPlanned = yr >= 2026 ? recMonthlyR[m - 1] : 0; // applica ricorrenti da 2026 in poi? Meglio su tutti gli anni solo se attivi e non doppi!
      // Allineiamo con la struttura di Marco: i Costi Ricorrenti attivi rappresentano il run-rate strutturale corrente
      const recEff = round2_(recMonthlyR[m - 1]);
      const recGap = Math.max(0, round2_(recEff - mov.uscRic));

      const uscManuali = round2_(mov.usc);
      const uscProjBud = isBudgetYear ? round2_(pb.spe) : 0;

      // Per Flusso Cassa Consuntivo puro (senza budget):
      const entCassaCons = round2_(ricDal + altreEntManuali);
      const uscCassaCons = round2_(recGap + uscManuali);
      const margineCassaCons = round2_(entCassaCons - uscCassaCons);

      // Per Flusso Previsionale / Misto (anni budget usa Budget ricavi + Budget progetti coerenti)
      const budRicMese = isBudgetYear ? round2_(budgetRicaviTotal * weights[m - 1]) : ricDal;
      const entPrev = isBudgetYear ? round2_(budRicMese + pb.ent + mov.entNonProj) : entCassaCons;
      const uscPrev = isBudgetYear ? round2_(recEff + pb.spe + mov.uscNonProj) : uscCassaCons;
      const marginePrev = round2_(entPrev - uscPrev);

      // Competenza CE (coerente con ricavi pro-rata DAL-AL)
      const entCE = round2_(ricComp + altreEntManuali);
      const margineCE = round2_(entCE - uscCassaCons);

      const tasse = marginePrev > 0 ? round2_(marginePrev * params.aliquotaFiscalePct) : 0;
      const netto = round2_(marginePrev - tasse);
      cassaCum = round2_(cassaCum + netto);

      if (yr === baseYear && m === 12) cassaFineBaseYear = cassaCum;

      let stato = 'Surplus';
      if (netto < -0.005) stato = 'Deficit';
      else if (cassaCum < params.sogliaCassaMinima) stato = 'Alert Liquidità';

      flowRows.push({
        periodo: yr + '-' + (m < 10 ? '0' + m : m) + '-01',
        anno: yr,
        meseNum: m,
        meseNome: MESI_IT[m - 1],
        isBudget: isBudgetYear,
        ricaviDal: ricDal,
        ricaviBudgetDal: budRicMese,
        ricaviComp: ricComp,
        altreEntrateManuali: altreEntManuali,
        entrateProgettiBudget: isBudgetYear ? round2_(pb.ent) : 0,
        totaleEntrateCassa: entCassaCons,
        totaleEntratePreviste: entPrev,
        costiRicorrenti: recEff,
        usciteManuali: uscManuali,
        usciteProgettiBudget: uscProjBud,
        totaleUsciteCassa: uscCassaCons,
        totaleUscitePreviste: uscPrev,
        margineCassaCons: margineCassaCons,
        margineCassa: marginePrev,
        margineCE: margineCE,
        tasseStimate: tasse,
        flussoNetto: netto,
        cassaCumulata: cassaCum,
        scostamentoSoglia: round2_(cassaCum - params.sogliaCassaMinima),
        stato: stato
      });
    }
  });

  // Tabella Budget Target Year dedicata (coerente al 100%, ZERO mix tra entrate reali e spese budget!)
  const budgetRows = [];
  let cassaCumBud = cassaFineBaseYear;
  for (let m = 1; m <= 12; m++) {
    const k = tYear + '-' + m;
    const pb = projBudByYM[k] || { ent: 0, spe: 0 };
    const quota = weights[m - 1];
    const ricBud = round2_(budgetRicaviTotal * quota);
    const giaContrDal = round2_(dalTargetArr[m - 1] || 0);
    const gapVendite = round2_(ricBud - giaContrDal);
    const compContr = round2_(compTargetArr[m - 1] || 0);
    const altreEnt = round2_(pb.ent);
    const totEnt = round2_(ricBud + altreEnt);
    const recM = recMonthlyR[m - 1];
    const speProj = round2_(pb.spe);
    const totUsc = round2_(recM + speProj);
    const margineOp = round2_(totEnt - totUsc);
    const tasse = margineOp > 0 ? round2_(margineOp * params.aliquotaFiscalePct) : 0;
    const netto = round2_(margineOp - tasse);
    cassaCumBud = round2_(cassaCumBud + netto);

    budgetRows.push({
      meseNum: m,
      meseNome: MESI_IT[m - 1],
      quotaPct: round4_(quota),
      ricaviBudgetDal: ricBud,
      giaContrattualizzatiDal: giaContrDal,
      gapNuoveVendite: gapVendite,
      compContrattualizzata: compContr,
      altreEntrateProgetti: altreEnt,
      totaleEntrate: totEnt,
      costiRicorrenti: recM,
      speseProgetti: speProj,
      totaleUscite: totUsc,
      margineOperativo: margineOp,
      tasseStimate: tasse,
      flussoNetto: netto,
      cassaCumulata: cassaCumBud
    });
  }

  return {
    targetYear: tYear,
    baseYear: baseYear,
    seasonalityWeights: weights.map(round4_),
    runRateBaseYear: runRateStag,
    budgetRicaviTotal: budgetRicaviTotal,
    cassaInizialeTarget: cassaFineBaseYear,
    recMonthlyTotals: recMonthlyR,
    recAnnualTotal: recAnnualTotal,
    flowRows: flowRows,
    budgetRows: budgetRows
  };
}

/* ============================================================================
 * 6. API PUBBLICA PER LA WEB APP (LETTURA)
 * ============================================================================ */

function getDashboardData(targetYear, forceRefresh) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const cacheKey = DASH_CONFIG.CACHE_KEY_PREFIX + 'payload_' + tYear;
  const cache = CacheService.getScriptCache();

  if (!forceRefresh) {
    try {
      const cached = cache.get(cacheKey);
      if (cached) return JSON.parse(cached);
    } catch (e) {}
  }

  const params = readConfigParams_();
  const csv = analyzeImportCsv_();
  const recurring = readRecurringCosts_();
  const movements = readCashMovements_();
  const projects = readProjects_(movements);
  const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

  const projTot = projects.reduce(function(acc, p) {
    acc.budgetEntrate += p.budgetEntrate;
    acc.budgetSpese += p.budgetSpese;
    acc.saldoPrevisto += p.saldoPrevisto;
    acc.entrateReali += p.entrateReali;
    acc.speseReali += p.speseReali;
    acc.saldoReale += p.saldoReale;
    return acc;
  }, { budgetEntrate: 0, budgetSpese: 0, saldoPrevisto: 0, entrateReali: 0, speseReali: 0, saldoReale: 0 });
  Object.keys(projTot).forEach(function(k) { projTot[k] = round2_(projTot[k]); });

  const payload = {
    meta: {
      spreadsheetName: getSpreadsheet_().getName(),
      generatedAt: Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm:ss'),
      targetYear: tYear,
      baseYear: tYear - 1,
      availableYears: csv.years.length ? csv.years : [2025, 2026, 2027]
    },
    params: params,
    csv: csv,
    recurring: recurring,
    movements: movements,
    projects: projects,
    projectsTotal: projTot,
    model: model
  };

  try {
    const str = JSON.stringify(payload);
    if (str.length < 95000) {
      cache.put(cacheKey, str, DASH_CONFIG.CACHE_TTL_SEC);
    }
  } catch (e) {}

  return payload;
}

/* ============================================================================
 * 7. API DI SCRITTURA BIDIREZIONALE (DASHBOARD -> GOOGLE SHEETS)
 * ============================================================================ */

function withLock_(fn) {
  const lock = LockService.getScriptLock();
  lock.waitLock(25000);
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function saveConfigParams(params) {
  return withLock_(function() {
    const sh = getSheetFlex_('KPI', true);
    const updates = [
      { match: 'cassainiziale', label: 'Cassa Iniziale (01/01/2025)', val: round2_(parseNumber_(params.cassaIniziale)), fmt: '#,##0.00' },
      { match: 'crescitaricavibudget', label: 'Crescita Ricavi Budget 2027 %', val: parsePercent_(params.crescitaBudgetPct, 0.10), fmt: '0.00%' },
      { match: 'aliquotafiscale', label: 'Aliquota Fiscale Stimata %', val: parsePercent_(params.aliquotaFiscalePct, 0.24), fmt: '0.00%' },
      { match: 'sogliaalertcassa', label: 'Soglia Alert Cassa Minima (EUR)', val: round2_(parseNumber_(params.sogliaCassaMinima)), fmt: '#,##0.00' }
    ];

    const vals = sh.getDataRange().getValues();
    updates.forEach(function(u) {
      let found = false;
      for (let i = 0; i < Math.min(vals.length, 25); i++) {
        if (normalizeKey_(vals[i][0]).indexOf(u.match) !== -1) {
          sh.getRange(i + 1, 2).setValue(u.val).setNumberFormat(u.fmt);
          found = true;
          break;
        }
      }
      if (!found) {
        const row = Math.max(2, sh.getLastRow() + 1);
        sh.getRange(row, 1, 1, 2).setValues([[u.label, u.val]]);
        sh.getRange(row, 2).setNumberFormat(u.fmt);
      }
    });

    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(params.targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function saveRecurringCost(item) {
  return withLock_(function() {
    const sh = getSheetFlex_('RICORRENTI', true);
    ensureRecurringHeaders_(sh);

    const lastRow = sh.getLastRow();
    let id = item.id ? parseInt(item.id, 10) : 0;
    let targetRow = 0;

    if (id && lastRow >= 3) {
      const ids = sh.getRange(3, 1, lastRow - 2, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (Number(ids[i][0]) === id) { targetRow = i + 3; break; }
      }
    }

    if (!targetRow) {
      // Trova prossimo ID e prima riga vuota da riga 3
      let maxId = 0;
      let firstEmpty = 0;
      if (lastRow >= 3) {
        const rows = sh.getRange(3, 1, lastRow - 2, 2).getValues();
        for (let i = 0; i < rows.length; i++) {
          const rid = Number(rows[i][0]) || 0;
          if (rid > maxId) maxId = rid;
          if (!firstEmpty && !rows[i][0] && !String(rows[i][1] || '').trim()) {
            firstEmpty = i + 3;
          }
        }
      }
      id = id || (maxId + 1);
      targetRow = firstEmpty || Math.max(3, lastRow + 1);
    }

    const importo = round2_(parseNumber_(item.importo));
    const freq = String(item.frequenza || 'Mensile').trim();
    const meseInizio = Math.max(1, Math.min(12, parseInt(item.meseInizio, 10) || 1));
    const giorno = Math.max(1, Math.min(31, parseInt(item.giornoAddebito, 10) || 1));
    const attivo = item.attivo === true || isTruthyFlag_(item.attivo);
    const schedule = computeRecurringMonthlySchedule_(importo, freq, meseInizio, attivo);
    const annuo = round2_(schedule.reduce(function(a, b) { return a + b; }, 0));
    const equivMensile = round2_(annuo / 12);

    const rowData = [
      id,
      String(item.voce || '').trim(),
      String(item.categoria || 'Altro').trim(),
      String(item.fornitore || '').trim(),
      importo,
      freq,
      meseInizio,
      giorno,
      attivo ? 'Sì' : 'No',
      equivMensile,
      annuo,
      String(item.note || '').trim()
    ].concat(schedule);

    sh.getRange(targetRow, 1, 1, 24).setValues([rowData]);
    sh.getRange(targetRow, 5).setNumberFormat('#,##0.00');
    sh.getRange(targetRow, 10, 1, 2).setNumberFormat('#,##0.00');
    sh.getRange(targetRow, 13, 1, 12).setNumberFormat('#,##0.00');

    refreshRecurringTotalsRow_(sh);
    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(item.targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function deleteRecurringCost(id, targetYear) {
  return withLock_(function() {
    const sh = getSheetFlex_('RICORRENTI', false);
    if (!sh || sh.getLastRow() < 3) return getDashboardData(targetYear, true);
    const ids = sh.getRange(3, 1, sh.getLastRow() - 2, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (Number(ids[i][0]) === Number(id)) {
        sh.deleteRow(i + 3);
        break;
      }
    }
    refreshRecurringTotalsRow_(sh);
    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function saveProject(item) {
  return withLock_(function() {
    const sh = getSheetFlex_('PROGETTI', true);
    ensureProjectHeaders_(sh);

    const lastRow = sh.getLastRow();
    let id = item.id ? String(item.id).trim() : '';
    let targetRow = 0;

    if (id && lastRow >= 3) {
      const ids = sh.getRange(3, 1, lastRow - 2, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (String(ids[i][0]).trim() === id) { targetRow = i + 3; break; }
      }
    }

    if (!targetRow) {
      let maxId = 0;
      let firstEmpty = 0;
      if (lastRow >= 3) {
        const rows = sh.getRange(3, 1, lastRow - 2, 2).getValues();
        for (let i = 0; i < rows.length; i++) {
          const rid = parseInt(rows[i][0], 10) || 0;
          if (rid > maxId) maxId = rid;
          if (!firstEmpty && !rows[i][0] && !String(rows[i][1] || '').trim()) {
            firstEmpty = i + 3;
          }
        }
      }
      id = id || String(maxId + 1);
      targetRow = firstEmpty || Math.max(3, lastRow + 1);
    }

    const dInizio = parseDateSafe_(item.dataInizio);
    const dFine = parseDateSafe_(item.dataFine);
    const budEnt = round2_(parseNumber_(item.budgetEntrate));
    const budSpe = round2_(parseNumber_(item.budgetSpese));
    const saldoPrev = round2_(budEnt - budSpe);
    const meseImp = Math.max(1, Math.min(12, parseInt(item.meseImputazione, 10) || (dInizio ? dInizio.getMonth() + 1 : 1)));

    // Calcola reali da Movimenti Cassa per questo ID progetto
    const movements = readCashMovements_();
    let entReali = 0;
    let speReali = 0;
    movements.forEach(function(m) {
      if (String(m.idProgetto).trim() === id) {
        if (m.tipo === 'Entrata') entReali += m.importo;
        else speReali += m.importo;
      }
    });
    entReali = round2_(entReali);
    speReali = round2_(speReali);
    const saldoReale = round2_(entReali - speReali);
    const scost = round2_(saldoReale - saldoPrev);
    const esito = saldoReale > 0 ? (saldoReale >= saldoPrev ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)') : (saldoReale < 0 ? 'Negativo / Deficit' : 'In Corso');

    const rowData = [
      id,
      String(item.nome || '').trim(),
      String(item.responsabile || '').trim(),
      String(item.stato || 'In Corso').trim(),
      dInizio ? formatIsoDate_(dInizio) : '',
      dFine ? formatIsoDate_(dFine) : '',
      meseImp,
      budEnt,
      budSpe,
      saldoPrev,
      entReali,
      speReali,
      saldoReale,
      scost,
      esito,
      String(item.note || '').trim()
    ];

    sh.getRange(targetRow, 1, 1, 16).setValues([rowData]);
    sh.getRange(targetRow, 8, 1, 7).setNumberFormat('#,##0.00');

    refreshProjectRollupsAndTotals_(sh, movements);
    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(item.targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function deleteProject(id, targetYear) {
  return withLock_(function() {
    const sh = getSheetFlex_('PROGETTI', false);
    if (!sh || sh.getLastRow() < 3) return getDashboardData(targetYear, true);
    const ids = sh.getRange(3, 1, sh.getLastRow() - 2, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (String(ids[i][0]).trim() === String(id).trim()) {
        sh.deleteRow(i + 3);
        break;
      }
    }
    refreshProjectRollupsAndTotals_(sh, readCashMovements_());
    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function saveCashMovement(item) {
  return withLock_(function() {
    const sh = getSheetFlex_('MOVIMENTI', true);
    ensureMovementHeaders_(sh);

    const lastRow = sh.getLastRow();
    let id = item.id ? parseInt(item.id, 10) : 0;
    let targetRow = 0;

    if (id && lastRow >= 2) {
      const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
      for (let i = 0; i < ids.length; i++) {
        if (Number(ids[i][0]) === id) { targetRow = i + 2; break; }
      }
    }

    if (!targetRow) {
      let maxId = 0;
      if (lastRow >= 2) {
        const ids = sh.getRange(2, 1, lastRow - 1, 1).getValues();
        for (let i = 0; i < ids.length; i++) {
          const rid = Number(ids[i][0]) || 0;
          if (rid > maxId) maxId = rid;
        }
      }
      id = id || (maxId + 1);
      targetRow = Math.max(2, lastRow + 1);
    }

    const dt = parseDateSafe_(item.data) || new Date();
    const tipo = normalizeKey_(item.tipo).indexOf('usc') !== -1 ? 'Uscita' : 'Entrata';
    const importo = round2_(Math.abs(parseNumber_(item.importo)));

    const rowData = [
      id,
      formatIsoDate_(dt),
      dt.getFullYear(),
      dt.getMonth() + 1,
      tipo,
      String(item.categoria || 'Altro').trim(),
      String(item.descrizione || '').trim(),
      String(item.controparte || '').trim(),
      item.idProgetto !== undefined && item.idProgetto !== null ? String(item.idProgetto).trim() : '',
      importo,
      String(item.metodoPagamento || '').trim(),
      String(item.statoPagamento || 'Pagato').trim(),
      item.ricorrenteRef !== undefined && item.ricorrenteRef !== null ? String(item.ricorrenteRef).trim() : '',
      String(item.note || '').trim()
    ];

    sh.getRange(targetRow, 1, 1, 14).setValues([rowData]);
    sh.getRange(targetRow, 2).setNumberFormat('yyyy-mm-dd');
    sh.getRange(targetRow, 10).setNumberFormat('#,##0.00');

    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(item.targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

function deleteCashMovement(id, targetYear) {
  return withLock_(function() {
    const sh = getSheetFlex_('MOVIMENTI', false);
    if (!sh || sh.getLastRow() < 2) return getDashboardData(targetYear, true);
    const ids = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (let i = 0; i < ids.length; i++) {
      if (Number(ids[i][0]) === Number(id)) {
        sh.deleteRow(i + 2);
        break;
      }
    }
    clearDashboardCache();
    syncAllSummarySheets();
    return getDashboardData(targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
  });
}

/**
 * Materializza i costi ricorrenti attivi previsti in (anno, mese) dentro
 * Movimenti Cassa, saltando quelli già registrati (match su Ricorrente_Ref + Anno + Mese).
 */
function generaMovimentiDaRicorrenti(anno, mese, statoPagamento, targetYear) {
  return withLock_(function() {
    const yr = parseInt(anno, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const ms = Math.max(1, Math.min(12, parseInt(mese, 10) || 1));
    const stato = statoPagamento || 'Previsto';

    const rec = readRecurringCosts_();
    const mov = readCashMovements_();
    const existingKeys = {};
    let maxId = 0;
    mov.forEach(function(m) {
      if (m.id > maxId) maxId = m.id;
      if (m.ricorrenteRef) existingKeys[m.ricorrenteRef + '|' + m.anno + '|' + m.mese] = true;
    });

    const sh = getSheetFlex_('MOVIMENTI', true);
    ensureMovementHeaders_(sh);

    const newRows = [];
    rec.forEach(function(c) {
      if (!c.attivo) return;
      const amt = c.mesi[ms - 1] || 0;
      if (amt <= 0) return;
      const key = String(c.id) + '|' + yr + '|' + ms;
      if (existingKeys[key]) return;
      maxId++;
      const maxDay = new Date(yr, ms, 0).getDate();
      const day = Math.min(c.giornoAddebito || 1, maxDay);
      const dtStr = formatIsoDate_(new Date(yr, ms - 1, day));
      newRows.push([
        maxId, dtStr, yr, ms, 'Uscita', c.categoria || 'Costi Ricorrenti',
        c.voce, c.fornitore || '', '', round2_(amt), '', stato, String(c.id),
        'Generato da costo ricorrente (' + c.frequenza + ')'
      ]);
    });

    if (newRows.length > 0) {
      const startRow = Math.max(2, sh.getLastRow() + 1);
      sh.getRange(startRow, 1, newRows.length, 14).setValues(newRows);
      sh.getRange(startRow, 2, newRows.length, 1).setNumberFormat('yyyy-mm-dd');
      sh.getRange(startRow, 10, newRows.length, 1).setNumberFormat('#,##0.00');
    }

    clearDashboardCache();
    syncAllSummarySheets();
    return {
      createdCount: newRows.length,
      data: getDashboardData(targetYear || yr, true)
    };
  });
}

/* ============================================================================
 * 8. IMPORTAZIONE SICURA CSV DAL GESTIONALE (ANTI-CORRUZIONE DURATE)
 * ============================================================================ */

function importCsvRows(csvText, mode, targetYear) {
  return withLock_(function() {
    if (!csvText || !String(csvText).trim()) {
      throw new Error('File CSV vuoto o non valido.');
    }
    const cleanText = String(csvText).replace(/^\uFEFF/, '');
    const firstLine = cleanText.split(/\r?\n/)[0] || '';
    const delimiter = (firstLine.split(';').length >= firstLine.split(',').length) ? ';' : ',';
    const parsed = Utilities.parseCsv(cleanText, delimiter);

    if (!parsed || parsed.length < 2) {
      throw new Error('Il file CSV non contiene righe dati oltre all\'intestazione.');
    }

    const headerRow = parsed[0].map(function(h) { return String(h || '').trim(); });
    const hNorm = headerRow.map(normalizeKey_);
    const idxDal = findCol_(hNorm, ['dal'], 9);
    const idxAl = findCol_(hNorm, ['al'], 10);
    const idxVal = findCol_(hNorm, ['valore'], 17);
    const idxNome = findCol_(hNorm, ['nome'], 0);
    const idxCog = findCol_(hNorm, ['cognome'], 1);
    const idxEmail = findCol_(hNorm, ['email'], 3);
    const idxAbb = findCol_(hNorm, ['abbonamento'], 8);

    const outRows = [];
    for (let i = 1; i < parsed.length; i++) {
      const r = parsed[i];
      if (!r || r.length < 3 || r.join('').trim() === '') continue;
      // Normalizza a 18 colonne
      const row = new Array(18).fill('');
      for (let c = 0; c < Math.min(18, r.length); c++) {
        row[c] = String(r[c] === undefined || r[c] === null ? '' : r[c]).trim();
      }
      const d0 = parseDateSafe_(row[idxDal]);
      const d1 = parseDateSafe_(row[idxAl]);
      row[idxDal] = d0 ? formatIsoDate_(d0) : row[idxDal];
      row[idxAl] = d1 ? formatIsoDate_(d1) : row[idxAl];
      // VALORE come float puro (impedisce conversione a durata PT..H!)
      const valFloat = round2_(parseNumber_(row[idxVal]));
      row[idxVal] = valFloat;
      outRows.push(row);
    }

    const sh = getSheetFlex_('IMPORT_CSV', true);
    const stdHeaders = [
      'NOME','COGNOME','SESSO','EMAIL','TELEFONO','PREFISSO','CELLULARE',
      'RAGIONE SOCIALE','ABBONAMENTO','DAL','AL','STATO','ESAURITO',
      'RESTANTI','FUTURE','TERMINATO','STAFF','VALORE'
    ];

    let importedCount = 0;
    let skippedCount = 0;

    if (mode === 'append' && sh.getLastRow() >= 2) {
      const existing = sh.getRange(2, 1, sh.getLastRow() - 1, 18).getValues();
      const seen = {};
      existing.forEach(function(er) {
        const ed0 = parseDateSafe_(er[idxDal]);
        const ed1 = parseDateSafe_(er[idxAl]);
        const ev = round2_(parseNumber_(er[idxVal]));
        const key = [er[idxNome], er[idxCog], String(er[idxEmail] || '').toLowerCase(), er[idxAbb], ed0 ? formatIsoDate_(ed0) : er[idxDal], ed1 ? formatIsoDate_(ed1) : er[idxAl], ev].join('|');
        seen[key] = true;
      });
      const toAppend = [];
      outRows.forEach(function(nr) {
        const key = [nr[idxNome], nr[idxCog], String(nr[idxEmail] || '').toLowerCase(), nr[idxAbb], nr[idxDal], nr[idxAl], nr[idxVal]].join('|');
        if (seen[key]) { skippedCount++; return; }
        seen[key] = true;
        toAppend.push(nr);
      });
      if (toAppend.length > 0) {
        const startRow = sh.getLastRow() + 1;
        sh.getRange(startRow, 1, toAppend.length, 18).setValues(toAppend);
        sh.getRange(startRow, 10, toAppend.length, 2).setNumberFormat('yyyy-mm-dd');
        sh.getRange(startRow, 18, toAppend.length, 1).setNumberFormat('0.00');
      }
      importedCount = toAppend.length;
    } else {
      // Modalità sostituzione completa (raccomandata per export completo App Palestre)
      sh.clearContents();
      sh.getRange(1, 1, 1, 18).setValues([stdHeaders]);
      if (outRows.length > 0) {
        // Forza formato numerico PRIMA e DOPO la scrittura per sicurezza locale IT
        sh.getRange(2, 10, outRows.length, 2).setNumberFormat('@');
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
        sh.getRange(2, 1, outRows.length, 18).setValues(outRows);
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
      }
      importedCount = outRows.length;
    }

    clearDashboardCache();
    syncAllSummarySheets();
    return {
      importedCount: importedCount,
      skippedCount: skippedCount,
      mode: mode || 'replace',
      data: getDashboardData(targetYear || DASH_CONFIG.DEFAULT_TARGET_YEAR, true)
    };
  });
}

/* ============================================================================
 * 9. SINCRONIZZAZIONE E RIGENERAZIONE DI TUTTI I FOGLI RIEPILOGO
 * ============================================================================ */

function ensureRecurringHeaders_(sh) {
  if (sh.getLastRow() >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return;
  const headers = [
    'ID_Costo','Voce_Costo','Categoria','Fornitore','Importo_Singola_Scadenza',
    'Frequenza','Mese_Inizio','Giorno_Addebito','Attivo','Equivalente_Mensile',
    'Impatto_Annuo_Stimato','Note','1','2','3','4','5','6','7','8','9','10','11','12'
  ];
  sh.getRange(1, 1, 1, 24).setValues([headers]);
  sh.getRange(2, 1, 1, 24).setValues([['TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',0,0,'',0,0,0,0,0,0,0,0,0,0,0,0]]);
}

function refreshRecurringTotalsRow_(sh) {
  const list = readRecurringCosts_();
  const sumM = [0,0,0,0,0,0,0,0,0,0,0,0];
  let sumEq = 0;
  let sumAnn = 0;
  list.forEach(function(c) {
    if (!c.attivo) return;
    sumEq += c.equivMensile;
    sumAnn += c.impattoAnnuo;
    for (let m = 0; m < 12; m++) sumM[m] += c.mesi[m];
  });
  sh.getRange(2, 1, 1, 24).setValues([[
    'TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',
    round2_(sumEq), round2_(sumAnn), ''
  ].concat(sumM.map(round2_))]);
  sh.getRange(2, 10, 1, 2).setNumberFormat('#,##0.00');
  sh.getRange(2, 13, 1, 12).setNumberFormat('#,##0.00');
}

function ensureProjectHeaders_(sh) {
  if (sh.getLastRow() >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return;
  const headers = [
    'ID_Progetto','Nome_Progetto','Responsabile','Stato','Data_Inizio','Data_Fine_Prevista',
    'Mese_Imputazione_Budget','Budget_Entrate_Previste','Budget_Spese_Previste','Saldo_Previsto',
    'Entrate_Reali','Spese_Reali','Saldo_Reale','Scostamento_Budget','Esito','Note'
  ];
  sh.getRange(1, 1, 1, 16).setValues([headers]);
  sh.getRange(2, 1, 1, 16).setValues([['TOTALE PROGETTI','','','','','','',0,0,0,0,0,0,0,'In Pareggio','']]);
}

function refreshProjectRollupsAndTotals_(sh, movements) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  const movByProj = {};
  (movements || []).forEach(function(m) {
    if (!m.idProgetto) return;
    if (!movByProj[m.idProgetto]) movByProj[m.idProgetto] = { ent: 0, usc: 0 };
    if (m.tipo === 'Entrata') movByProj[m.idProgetto].ent += m.importo;
    else movByProj[m.idProgetto].usc += m.importo;
  });

  let tBE = 0, tBS = 0, tSP = 0, tER = 0, tSR = 0, tSReal = 0;
  if (lastRow >= 3) {
    const rows = sh.getRange(3, 1, lastRow - 2, 16).getValues();
    for (let i = 0; i < rows.length; i++) {
      const id = String(rows[i][0] || '').trim();
      const nome = String(rows[i][1] || '').trim();
      if (!id && !nome) continue;
      const be = round2_(parseNumber_(rows[i][7]));
      const bs = round2_(parseNumber_(rows[i][8]));
      const sp = round2_(be - bs);
      const real = movByProj[id] || { ent: 0, usc: 0 };
      const er = round2_(real.ent);
      const sr = round2_(real.usc);
      const sreal = round2_(er - sr);
      const scost = round2_(sreal - sp);
      let esito = 'In Pareggio';
      if (sreal > 0.005) esito = (sreal >= sp ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)');
      else if (sreal < -0.005) esito = 'Negativo / Deficit';
      else if (sp > 0) esito = 'In Corso (Sotto Budget)';

      rows[i][9] = sp;
      rows[i][10] = er;
      rows[i][11] = sr;
      rows[i][12] = sreal;
      rows[i][13] = scost;
      rows[i][14] = esito;

      tBE += be; tBS += bs; tSP += sp; tER += er; tSR += sr; tSReal += sreal;
    }
    sh.getRange(3, 1, rows.length, 16).setValues(rows);
    sh.getRange(3, 8, rows.length, 7).setNumberFormat('#,##0.00');
  }

  const totScost = round2_(tSReal - tSP);
  const totEsito = tSReal > 0.005 ? (tSReal >= tSP ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)') : (tSReal < -0.005 ? 'Negativo / Deficit' : 'In Pareggio');
  sh.getRange(2, 1, 1, 16).setValues([[
    'TOTALE PROGETTI','','','','','','',
    round2_(tBE), round2_(tBS), round2_(tSP),
    round2_(tER), round2_(tSR), round2_(tSReal),
    totScost, totEsito, ''
  ]]);
  sh.getRange(2, 8, 1, 7).setNumberFormat('#,##0.00');
}

function ensureMovementHeaders_(sh) {
  if (sh.getLastRow() >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return;
  const headers = [
    'ID_Movimento','Data','Anno','Mese','Tipo','Categoria','Descrizione',
    'Controparte','ID_Progetto','Importo_EUR','Metodo_Pagamento',
    'Stato_Pagamento','Ricorrente_Ref','Note'
  ];
  sh.getRange(1, 1, 1, 14).setValues([headers]);
}

/**
 * Ricostruisce tutti i fogli calcolati/riepilogo leggendo dalle fonti vive:
 *   Import CSV + Costi Ricorrenti + Progetti + Movimenti Cassa + Parametri Dashboard KPI.
 */
function syncAllSummarySheets() {
  const params = readConfigParams_();
  const csv = analyzeImportCsv_();
  const recurring = readRecurringCosts_();
  const movements = readCashMovements_();
  const projects = readProjects_(movements);
  const targetYear = DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const model = buildFinancialModel_(csv, params, recurring, movements, projects, targetYear);

  // 1. Rollup Costi Ricorrenti & Progetti
  const shRec = getSheetFlex_('RICORRENTI', false);
  if (shRec) refreshRecurringTotalsRow_(shRec);

  const shProj = getSheetFlex_('PROGETTI', false);
  if (shProj) refreshProjectRollupsAndTotals_(shProj, movements);

  // 2. Aggiorna Flusso Cassa CE
  const shFlusso = getSheetFlex_('FLUSSO', true);
  const flussoHeader = [[
    'Periodo','Anno','Mese_Num','Mese_Nome','Ricavi_Abb_DAL','Ricavi_Abb_Competenza',
    'Altre_Entrate_Manuali','Totale_Entrate_Cassa','Costi_Ricorrenti','Uscite_Manuali_Cassa',
    'Uscite_Progetti_Budget','Totale_Uscite_Cassa','Margine_Cassa_Mensile','Margine_CE_Competenza',
    'Tasse_Stimate','Cassa_Cumulata','Scostamento_vs_Soglia','Stato_Mese'
  ]];
  const flussoData = model.flowRows.map(function(r) {
    return [
      r.periodo, r.anno, r.meseNum, r.meseNome,
      r.isBudget ? r.ricaviBudgetDal : r.ricaviDal,
      r.ricaviComp, r.isBudget ? r.entrateProgettiBudget : r.altreEntrateManuali,
      r.totaleEntratePreviste, r.costiRicorrenti, r.usciteManuali,
      r.usciteProgettiBudget, r.totaleUscitePreviste,
      r.margineCassa, r.margineCE, r.tasseStimate,
      r.cassaCumulata, r.scostamentoSoglia, r.stato
    ];
  });
  shFlusso.clearContents();
  shFlusso.getRange(1, 1, 1, 18).setValues(flussoHeader);
  if (flussoData.length) {
    shFlusso.getRange(2, 1, flussoData.length, 18).setValues(flussoData);
    shFlusso.getRange(2, 5, flussoData.length, 13).setNumberFormat('#,##0.00');
  }

  // 3. Aggiorna Budget 2027
  const shBud = getSheetFlex_('BUDGET', true);
  const budMatrix = [];
  budMatrix.push(['BUDGET PREVISIONALE ' + targetYear + ' - CONTO ECONOMICO E CASSA MENSILE', '', '', '', '', '', '', '', '', '', '', '', '', '']);
  budMatrix.push(['Run-Rate FY' + model.baseYear + ' (EUR)', model.runRateBaseYear, 'Crescita ' + targetYear + ' %', params.crescitaBudgetPct, 'Budget Ricavi ' + targetYear, model.budgetRicaviTotal, 'Cassa Iniziale ' + targetYear, model.cassaInizialeTarget, '', '', '', '', '', '']);
  budMatrix.push(['Voce'].concat(MESI_BREVE_IT).concat(['Totale']));

  function pushBudRow_(label, key, isPct, isEndBal) {
    const arr = model.budgetRows.map(function(r) { return r[key]; });
    const tot = isEndBal ? arr[11] : round2_(arr.reduce(function(a, b) { return a + b; }, 0));
    budMatrix.push([label].concat(arr).concat([isPct ? 1 : tot]));
  }
  pushBudRow_('Quota Stagionalità % (2022–2025)', 'quotaPct', true, false);
  pushBudRow_('Ricavi Abbonamenti Budget ' + targetYear + ' (DAL)', 'ricaviBudgetDal', false, false);
  pushBudRow_('Ricavi Già Contrattualizzati ' + targetYear + ' (DAL)', 'giaContrattualizzatiDal', false, false);
  pushBudRow_('Gap da Coprire con Nuove Vendite', 'gapNuoveVendite', false, false);
  pushBudRow_('Ricavi Competenza Contrattualizzati (Pro-Rata)', 'compContrattualizzata', false, false);
  pushBudRow_('Altre Entrate da Progetti Previste', 'altreEntrateProgetti', false, false);
  pushBudRow_('Totale Entrate Previste ' + targetYear, 'totaleEntrate', false, false);
  pushBudRow_('Costi Ricorrenti Previsti', 'costiRicorrenti', false, false);
  pushBudRow_('Spese da Progetti Previste', 'speseProgetti', false, false);
  pushBudRow_('Totale Uscite Previste ' + targetYear, 'totaleUscite', false, false);
  pushBudRow_('Margine Operativo Mensile Previsto', 'margineOperativo', false, false);
  pushBudRow_('Tasse Stimate (su Margine Positivo)', 'tasseStimate', false, false);
  pushBudRow_('Flusso di Cassa Netto Previsto', 'flussoNetto', false, false);
  pushBudRow_('Cassa Cumulata Prevista', 'cassaCumulata', false, true);

  shBud.clearContents();
  shBud.getRange(1, 1, budMatrix.length, 14).setValues(budMatrix);
  shBud.getRange(4, 2, 1, 13).setNumberFormat('0.00%');
  shBud.getRange(5, 2, budMatrix.length - 4, 13).setNumberFormat('#,##0.00');
  shBud.getRange(2, 4).setNumberFormat('0.00%');

  // 4. Aggiorna Dashboard KPI (preserva righe parametri in cima)
  const shKpi = getSheetFlex_('KPI', true);
  const y25 = csv.byYearStats[2025] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
  const y26 = csv.byYearStats[2026] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
  const c26End = (model.flowRows.filter(function(r) { return r.anno === 2026 && r.meseNum === 12; })[0] || {}).cassaCumulata || 0;
  const c27End = (model.budgetRows[11] || {}).cassaCumulata || 0;
  const projSaldoPrev = projects.reduce(function(a, p) { return a + p.saldoPrevisto; }, 0);
  const projSaldoReale = projects.reduce(function(a, p) { return a + p.saldoReale; }, 0);

  const kpiBlock = [
    ['PARAMETRI CONFIGURABILI', 'Valore', 'Note', ''],
    ['Cassa Iniziale (01/01/2025)', params.cassaIniziale, 'Saldo iniziale editabile (EUR)', ''],
    ['Crescita Ricavi Budget 2027 %', params.crescitaBudgetPct, 'Driver crescita su Run-Rate 2026', ''],
    ['Aliquota Fiscale Stimata %', params.aliquotaFiscalePct, 'Impatto fiscale su margine positivo', ''],
    ['Soglia Alert Cassa Minima (EUR)', params.sogliaCassaMinima, 'Soglia minima di liquidità', ''],
    ['Run-Rate Stagionalizzato FY2026', model.runRateBaseYear, 'Stima automatica FY2026 (Gen-Nov + Dic stagionalizzato)', ''],
    ['ALERT AUDIT CSV (' + csv.audit.refDate + ')', 'Metrica', 'Dettaglio Riconciliazione', ''],
    ['Righe Duplicate Esatte', csv.audit.duplicateCount, 'Somma € ' + round2_(csv.audit.duplicateSum), ''],
    ['Righe con Valore €0,00', csv.audit.zeroCount, 'Inclusi omaggi, Drop In e Gift', ''],
    ['Righe con Data DAL Futura', csv.audit.futureCount, 'Valore € ' + round2_(csv.audit.futureSum), ''],
    ['Contratti Attivi', csv.audit.activeCount, csv.audit.activeUniqueClients + ' clienti unici | € ' + csv.audit.activeValue + ' (' + csv.audit.expiryBuckets.le30.count + ' scad. <=30gg)', ''],
    ['Residuo Competenza 2028+', csv.compBeyond2027, 'Quota pro-rata oltre 2027', ''],
    ['Celle VALORE corrotte (Durata)', csv.corruptedDurationCount, csv.corruptedDurationCount ? 'Usare Importa CSV nella Web App!' : 'OK - tutte numeriche', ''],
    ['QUADRO KPI RIEPILOGATIVO', 'Valore', 'Confronto / Target', 'Fonte / Stato'],
    ['Ricavi Storici Totali CSV (DAL)', csv.totalDal, csv.totalComp, 'Quadratura diff: € ' + round2_(csv.totalDal - csv.totalComp)],
    ['Ricavi 2025 (DAL)', y25.dal, y25.nAbb, y25.clientiUnici + ' clienti unici'],
    ['Ricavi 2026 Consuntivo (DAL)', y26.dal, y25.dal ? round4_(y26.dal / y25.dal - 1) : 0, y26.nAbb + ' abb. | ' + y26.clientiUnici + ' clienti'],
    ['Ricavi 2026 Competenza Pro-Rata', y26.comp, y25.comp ? round4_(y26.comp / y25.comp - 1) : 0, 'Pro-rata DAL–AL'],
    ['Stima FY2026 Stagionalizzata', model.runRateBaseYear, y25.dal ? round4_(model.runRateBaseYear / y25.dal - 1) : 0, 'Gen–Nov + Dic stagionalizzato'],
    ['Budget Ricavi ' + targetYear + ' (DAL)', model.budgetRicaviTotal, params.crescitaBudgetPct, 'Target su Run-Rate ' + model.baseYear],
    ['Ricavi Contrattualizzati ' + targetYear + ' (Comp.)', (csv.byYearStats[targetYear] || {}).comp || 0, model.budgetRicaviTotal ? round4_(((csv.byYearStats[targetYear] || {}).comp || 0) / model.budgetRicaviTotal) : 0, 'Copertura da contratti attivi'],
    ['Ticket Medio 2026 (Positivo)', y26.ticketMedioPos, y25.ticketMedioPos, 'vs 2025'],
    ['Valore Contratti Attivi', csv.audit.activeValue, csv.audit.activeCount, 'Contratti attivi non terminati'],
    ['Costi Ricorrenti Annui Stimati', model.recAnnualTotal, round2_(model.recAnnualTotal / 12), 'Equivalente mensile in col. C'],
    ['Saldo Progetti (Previsto vs Reale)', round2_(projSaldoPrev), round2_(projSaldoReale), projects.length + ' progetti registrati'],
    ['Cassa Cumulata Fine 2026', c26End, params.sogliaCassaMinima, c26End >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia'],
    ['Cassa Cumulata Prevista Fine ' + targetYear, c27End, round2_(c27End - c26End), c27End >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia']
  ];
  shKpi.clearContents();
  shKpi.getRange(1, 1, kpiBlock.length, 4).setValues(kpiBlock);
  shKpi.getRange(2, 2).setNumberFormat('#,##0.00');
  shKpi.getRange(3, 2, 2, 1).setNumberFormat('0.00%');
  shKpi.getRange(5, 2, 2, 1).setNumberFormat('#,##0.00');
  shKpi.getRange(15, 2, 13, 1).setNumberFormat('#,##0.00');
  shKpi.getRange(17, 3, 5, 1).setNumberFormat('0.00%');

  // 5. Aggiorna Matrice Stagionalità (Comp + DAL)
  const shStag = getSheetFlex_('STAGIONALITA', true);
  const yrs = [];
  for (let y = 2018; y <= 2027; y++) yrs.push(y);
  const stagRows = [];
  stagRows.push(['Mese (Competenza Pro-Rata)'].concat(yrs.map(String)).concat(['Totale Riga', '']));
  for (let m = 0; m < 12; m++) {
    let rSum = 0;
    const row = [MESI_IT[m]];
    yrs.forEach(function(y) {
      const v = round2_((csv.compByYearMonth[String(y)] || [])[m] || 0);
      row.push(v); rSum += v;
    });
    row.push(round2_(rSum), '');
    stagRows.push(row);
  }
  const compTotRow = ['Totale Anno (Competenza)'];
  let compGrand = 0;
  yrs.forEach(function(y) {
    const v = round2_((csv.compByYearMonth[String(y)] || []).reduce(function(a, b) { return a + b; }, 0));
    compTotRow.push(v); compGrand += v;
  });
  compTotRow.push(round2_(compGrand), '');
  stagRows.push(compTotRow);
  stagRows.push(['Residuo Competenza 2028+', csv.compBeyond2027, 'Totale Riconciliato', csv.totalComp, 'Diff vs DAL', round2_(csv.totalDal - csv.totalComp)].concat(new Array(7).fill('')));

  stagRows.push(['Mese (DAL / Cassa Abb.)'].concat(yrs.map(String)).concat(['Totale Riga', 'Quota Media % (2022-2025)']));
  for (let m = 0; m < 12; m++) {
    let rSum = 0;
    const row = [MESI_IT[m]];
    yrs.forEach(function(y) {
      const v = round2_((csv.dalByYearMonth[String(y)] || [])[m] || 0);
      row.push(v); rSum += v;
    });
    row.push(round2_(rSum), model.seasonalityWeights[m]);
    stagRows.push(row);
  }
  const dalTotRow = ['Totale Anno (DAL)'];
  let dalGrand = 0;
  yrs.forEach(function(y) {
    const v = round2_((csv.dalByYearMonth[String(y)] || []).reduce(function(a, b) { return a + b; }, 0));
    dalTotRow.push(v); dalGrand += v;
  });
  dalTotRow.push(round2_(dalGrand), 1);
  stagRows.push(dalTotRow);

  shStag.clearContents();
  shStag.getRange(1, 1, stagRows.length, 13).setValues(stagRows);
  shStag.getRange(17, 13, 13, 1).setNumberFormat('0.00%');

  // 6. Aggiorna Ricavi Storici CSV
  const shRic = getSheetFlex_('RICAVI_STORICI', true);
  const ricRows = [];
  ricRows.push(['Abbonamento (Top 2026)', 'N_Contratti', 'Ricavi_EUR', 'Media_EUR', 'Quota % su Totale 2026', '', '', '']);
  const tot26 = (csv.byYearStats[2026] || {}).dal || 0;
  (csv.topAbbYear['2026'] || []).slice(0, 12).forEach(function(a) {
    ricRows.push([a.nome, a.count, a.sum, a.avg, tot26 ? round4_(a.sum / tot26) : 0, '', '', '']);
  });
  ricRows.push(['Anno', 'N_Abb', 'Righe_Zero', 'Clienti_Unici', 'Ricavi_DAL', 'Ricavi_Competenza', 'Ticket_Medio', 'Ticket_Medio_Positivo']);
  yrs.forEach(function(y) {
    const st = csv.byYearStats[y] || { nAbb: 0, zeroRows: 0, clientiUnici: 0, dal: 0, comp: 0, ticketMedio: 0, ticketMedioPos: 0 };
    ricRows.push([y, st.nAbb, st.zeroRows, st.clientiUnici, st.dal, st.comp, st.ticketMedio, st.ticketMedioPos]);
  });
  ricRows.push(['Categoria', '2022', '2023', '2024', '2025', '2026', 'Quota % 2026', 'Var % 2025-2026']);
  CATEGORIE_ABB_ORDER.forEach(function(cat) {
    const m = csv.byCategoryYear[cat] || {};
    const v25 = round2_(m[2025] || 0);
    const v26 = round2_(m[2026] || 0);
    ricRows.push([cat, round2_(m[2022] || 0), round2_(m[2023] || 0), round2_(m[2024] || 0), v25, v26, tot26 ? round4_(v26 / tot26) : 0, v25 ? round4_(v26 / v25 - 1) : 0]);
  });
  ricRows.push(['Scadenza Contratti Attivi', 'N_Contratti', 'Valore_EUR', 'Quota % Valore', '', '', '', '']);
  const actTot = csv.audit.activeValue || 0;
  [['<=30 gg', csv.audit.expiryBuckets.le30], ['31-60 gg', csv.audit.expiryBuckets.b31_60], ['61-90 gg', csv.audit.expiryBuckets.b61_90], ['>90 gg', csv.audit.expiryBuckets.gt90]].forEach(function(b) {
    ricRows.push([b[0], b[1].count, b[1].val, actTot ? round4_(b[1].val / actTot) : 0, '', '', '', '']);
  });
  shRic.clearContents();
  shRic.getRange(1, 1, ricRows.length, 8).setValues(ricRows);

  clearDashboardCache();
  return { ok: true, updatedAt: Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm:ss') };
}
