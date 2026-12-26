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
/**
 * ============================================================================
 * DASHBOARD ECONOMICO-FINANZIARIA PALESTRA — BACKEND GOOGLE APPS SCRIPT (v2)
 * ============================================================================
 * Versione ottimizzata per dataset reali (~10.000 righe Import CSV, ~1.000
 * righe Movimenti Cassa) con sincronizzazione 100% SINCRONA verso i fogli
 * Google di riepilogo (compatibile con eventuali formule esterne).
 *
 * Principali ottimizzazioni v2:
 *   1. Cache chunkata dedicata al solo Import CSV (TTL 6h, verifica lastRow):
 *      evita la doppia rianalisi delle ~10.000 righe a ogni modifica CRUD e
 *      risolve il bug della cache silente (<95 KB) sul payload completo.
 *   2. Memoizzazione per esecuzione di Spreadsheet, mappa fogli (1 sola
 *      chiamata getSheets()) e normalizzazioni testo.
 *   3. Date/pro-rata in aritmetica intera pura JS (Howard Hinnant): zero
 *      chiamate Utilities.formatDate() nei loop e zero allocazioni Date.
 *   4. Letture singole per foglio database + aggiornamento in memoria +
 *      scritture selettive dei soli fogli dipendenti (niente clearContents()
 *      né setNumberFormat() ridondanti a ogni salvataggio).
 *   5. Costi ricorrenti applicati SOLO dal 2026 in poi nel modello finanziario.
 *   6. Piena retrocompatibilità con l'Index.html esistente (+ supporto
 *      opzionale `omitCsv` per payload ultra-leggeri nella nuova UI).
 *
 * Nota importante: verificare in Apps Script -> Impostazioni progetto che il
 * Fuso orario sia impostato su "Europe/Rome".
 */

 /* ============================================================================
 * BLOCCO A — CACHE, DATE EUROPE/ROME, PARSING E UTILITY CORRETTE
 * Sostituisce: clearCsvCache_, makeDateParts_, parseDateParts_,
 *              parseSmartNumber_, parsePercent_, classifyAbbonamento_,
 *              compareMovementsDesc_, computeProjectOutcome_
 * Aggiunge:    getTodayRomeParts_, recoverCorruptedDuration_,
 *              classifyMovementType_, normalizeWeightsExact_,
 *              allocateBudgetRounded_
 * ============================================================================ */

function clearCsvCache_() {
  try {
    const cache = CacheService.getScriptCache();
    const metaRaw = cache.get(DASH_CONFIG.CSV_CACHE_BASE + '_meta');
    const metaCount = metaRaw ? (parseInt(metaRaw, 10) || 0) : 0;
    const keys = [DASH_CONFIG.CSV_CACHE_BASE + '_meta'];
    const limit = Math.max(metaCount, 80); // allineato al limite max di putChunkedCache_
    for (let i = 0; i < limit; i++) {
      keys.push(DASH_CONFIG.CSV_CACHE_BASE + '_' + i);
    }
    cache.removeAll(keys);
  } catch (e) {}
  return { ok: true };
}

function getTodayRomeParts_() {
  const iso = Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'yyyy-MM-dd');
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7));
  const d = Number(iso.slice(8, 10));
  return { y: y, m: m, d: d, dayNum: daysFromCivil_(y, m, d), iso: iso };
}

function makeDateParts_(y, m, d) {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  if (y <= 1900 || y >= 2200 || m < 1 || m > 12 || d < 1 || d > daysInMonth_(y, m)) {
    return null;
  }
  return {
    y: y,
    m: m,
    d: d,
    dayNum: daysFromCivil_(y, m, d),
    iso: formatIsoYMD_(y, m, d)
  };
}

function parseDateParts_(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  if (typeof raw === 'object') {
    if (raw instanceof Date) {
      if (isNaN(raw.getTime())) return null;
      const y = raw.getFullYear();
      if (y <= 1900) return null;
      return makeDateParts_(y, raw.getMonth() + 1, raw.getDate());
    }
    return null;
  }
  const s = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (!s || /^\d{1,6}$/.test(s)) return null; // evita conversioni fittizie tipo new Date("2026") o "5"

  // Timestamp ISO completo con offset/Z: converte correttamente nel fuso Europe/Rome
  if (/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const dt = new Date(s);
    if (!isNaN(dt.getTime())) {
      const isoRome = Utilities.formatDate(dt, DASH_CONFIG.TIMEZONE, 'yyyy-MM-dd');
      return makeDateParts_(Number(isoRome.slice(0, 4)), Number(isoRome.slice(5, 7)), Number(isoRome.slice(8, 10)));
    }
  }

  // Fast-path YYYY-MM-DD / YYYY/MM/DD
  if (s.length >= 10) {
    const c4 = s.charCodeAt(4);
    const c7 = s.charCodeAt(7);
    if ((c4 === 45 || c4 === 47) && (c7 === 45 || c7 === 47)) {
      const y = Number(s.slice(0, 4));
      const m = Number(s.slice(5, 7));
      const d = Number(s.slice(8, 10));
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
        return makeDateParts_(y, m, d);
      }
    }
    // Fast-path DD-MM-YYYY / DD/MM/YYYY
    const c2 = s.charCodeAt(2);
    const c5 = s.charCodeAt(5);
    if ((c2 === 45 || c2 === 47) && (c5 === 45 || c5 === 47)) {
      const d = Number(s.slice(0, 2));
      const m = Number(s.slice(3, 5));
      const y = Number(s.slice(6, 10));
      if (!isNaN(y) && !isNaN(m) && !isNaN(d)) {
        return makeDateParts_(y, m, d);
      }
    }
  }

  let match = s.match(/^(\d{4})[-\/](\d{1,2})[-\/](\d{1,2})/);
  if (match) return makeDateParts_(Number(match[1]), Number(match[2]), Number(match[3]));
  match = s.match(/^(\d{1,2})[-\/](\d{1,2})[-\/](\d{4})/);
  if (match) return makeDateParts_(Number(match[3]), Number(match[2]), Number(match[1]));

  const parsed = new Date(s);
  if (!isNaN(parsed.getTime()) && parsed.getFullYear() > 1900) {
    return makeDateParts_(parsed.getFullYear(), parsed.getMonth() + 1, parsed.getDate());
  }
  return null;
}

/**
 * Recupera i valori convertiti erroneamente in durata da Google Sheets
 * (epoca seriale 1899-12-30, stringhe PT120H00M00.000S o HHH:MM[:SS]).
 * Esatto per qualsiasi importo >= 48 EUR purché i centesimi originali siano < 60.
 */
function recoverCorruptedDuration_(raw) {
  if (raw instanceof Date && !isNaN(raw.getTime())) {
    const epochDays = daysFromCivil_(1899, 12, 30);
    const curDays = daysFromCivil_(raw.getFullYear(), raw.getMonth() + 1, raw.getDate());
    const deltaDays = curDays - epochDays;
    const secCarry = Math.round(raw.getSeconds() / 60);
    const totalMins = (deltaDays * 24 + raw.getHours()) * 60 + raw.getMinutes() + secCarry;
    if (totalMins < 0) return 0;
    const hrs = Math.floor(totalMins / 60);
    const mins = totalMins % 60;
    return round2_(hrs + mins / 100);
  }
  const s = String(raw || '').trim();
  let m = s.match(/^PT(\d+)H(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/i);
  if (m) {
    const hrs = parseInt(m[1], 10) || 0;
    const mins = parseInt(m[2], 10) || 0;
    return round2_(hrs + mins / 100);
  }
  m = s.match(/^(\d{1,4}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const hrs = parseInt(m[1], 10) || 0;
    const mins = parseInt(m[2], 10) || 0;
    return round2_(hrs + mins / 100);
  }
  return 0;
}

function parseSmartNumber_(raw, isPercent) {
  if (raw === null || raw === undefined || raw === '') {
    return { val: 0, isCorruptedDuration: false };
  }
  if (typeof raw === 'number') {
    return { val: isNaN(raw) ? 0 : raw, isCorruptedDuration: false };
  }
  if (typeof raw === 'object') {
    if (raw instanceof Date) {
      if (raw.getFullYear() <= 1900) {
        return { val: NaN, isCorruptedDuration: true };
      }
      return { val: NaN, isCorruptedDuration: false };
    }
    return { val: 0, isCorruptedDuration: false };
  }
  const s = (typeof raw === 'string' ? raw : String(raw)).trim();
  if (!s) return { val: 0, isCorruptedDuration: false };
  if (/^PT\d+H/i.test(s) || /^\d{1,4}:\d{2}(:\d{2})?$/.test(s)) {
    return { val: NaN, isCorruptedDuration: true };
  }
  let clean = s.replace(/€|\s/g, '').replace('%', '');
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

function parsePercent_(raw, fallback, minVal, maxVal) {
  let val = fallback;
  if (raw !== null && raw !== undefined && raw !== '') {
    if (typeof raw === 'number') {
      if (!isNaN(raw)) val = Math.abs(raw) > 1 ? raw / 100 : raw;
    } else {
      const res = parseSmartNumber_(raw, true);
      if (!isNaN(res.val)) val = res.val;
    }
  }
  if (minVal !== undefined && val < minVal) val = minVal;
  if (maxVal !== undefined && val > maxVal) val = maxVal;
  return val;
}

function classifyAbbonamento_(nome) {
  const s = String(nome || '').toLowerCase();
  if (/\bpt\b|personal\s+trainer/.test(s)) return 'Personal Trainer';
  if (s.indexOf('annuale') !== -1) return 'Annuale';
  if (s.indexOf('semestrale') !== -1) return 'Semestrale';
  if (s.indexOf('trimestrale') !== -1) return 'Trimestrale';
  if (s.indexOf('mensile') !== -1) return 'Mensile';
  if (s.indexOf('ingressi') !== -1 || s.indexOf('drop in') !== -1 || s.indexOf('dropin') !== -1 || s.indexOf('drop-in') !== -1) {
    return 'Ingressi / Drop-in';
  }
  return 'Altro / Programmi';
}

function classifyMovementType_(raw) {
  const k = normalizeKey_(raw);
  if (k.indexOf('usc') !== -1 || k.indexOf('spes') !== -1 || k.indexOf('cost') !== -1 || k === 'u') {
    return 'Uscita';
  }
  return 'Entrata';
}

function compareMovementsDesc_(a, b) {
  if (a.data < b.data) return 1;
  if (a.data > b.data) return -1;
  return (Number(b.id) || 0) - (Number(a.id) || 0);
}

function computeProjectOutcome_(saldoReale, saldoPrev) {
  if (saldoReale > 0.005) {
    return saldoReale >= (saldoPrev - 0.005) ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)';
  }
  if (saldoReale < -0.005) {
    return 'Negativo / Deficit';
  }
  if (saldoPrev > 0.005) return 'In Corso (Sotto Budget)';
  return 'In Pareggio';
}

/**
 * Arrotonda 12 pesi a 4 decimali garantendo somma ESATTA = 1.0000 (metodo del resto più grande).
 */
function normalizeWeightsExact_(rawWeights) {
  const scaled = rawWeights.map(function(w) { return (Number(w) || 0) * 10000; });
  const floors = scaled.map(Math.floor);
  let sumFloors = 0;
  for (let i = 0; i < floors.length; i++) sumFloors += floors[i];
  let rem = 10000 - sumFloors;
  if (rem > 0) {
    const order = scaled.map(function(v, i) { return { i: i, frac: v - floors[i] }; })
      .sort(function(a, b) { return b.frac - a.frac; });
    for (let k = 0; k < rem; k++) floors[order[k % order.length].i]++;
  } else if (rem < 0) {
    const order = scaled.map(function(v, i) { return { i: i, frac: v - floors[i] }; })
      .sort(function(a, b) { return a.frac - b.frac; });
    for (let k = 0; k < -rem; k++) floors[order[k % order.length].i]--;
  }
  return floors.map(function(x) { return x / 10000; });
}

/**
 * Ripartisce un totale in centesimi secondo i pesi dati garantendo somma ESATTA = round2_(total).
 */
function allocateBudgetRounded_(total, weights) {
  const totalCents = Math.round((Number(total) || 0) * 100);
  const exactCents = weights.map(function(w) { return totalCents * w; });
  const floors = exactCents.map(Math.floor);
  let sumFloors = 0;
  for (let i = 0; i < floors.length; i++) sumFloors += floors[i];
  let rem = totalCents - sumFloors;
  if (rem > 0) {
    const order = exactCents.map(function(v, i) { return { i: i, frac: v - floors[i] }; })
      .sort(function(a, b) { return b.frac - a.frac; });
    for (let k = 0; k < rem; k++) floors[order[k % order.length].i]++;
  } else if (rem < 0) {
    const order = exactCents.map(function(v, i) { return { i: i, frac: v - floors[i] }; })
      .sort(function(a, b) { return a.frac - b.frac; });
    for (let k = 0; k < -rem; k++) floors[order[k % order.length].i]--;
  }
  return floors.map(function(c) { return c / 100; });
}


/* ============================================================================
 * BLOCCO B — PARSING FOGLI DATABASE (ID SENZA COLLISIONI & ANNO BUDGET)
 * Sostituisce: parseRecurringRows_, parseMovementRows_, parseProjectRows_
 * ============================================================================ */

function parseRecurringRows_(data) {
  const list = [];
  let maxId = 0;
  for (let i = 0; i < data.length; i++) {
    const rid = Number(data[i][0]);
    if (isFinite(rid) && rid > maxId) maxId = rid;
  }
  let nextSynthId = Math.floor(maxId) + 1;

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
    let annuo = 0;
    for (let m = 0; m < 12; m++) annuo += schedule[m];
    annuo = round2_(annuo);
    const equivMensile = round2_(annuo / 12);
    const parsedId = (idRaw !== '' && idRaw !== null && isFinite(Number(idRaw)) && Number(idRaw) > 0)
      ? Number(idRaw)
      : nextSynthId++;

    list.push({
      rowIndex: i + 3,
      id: parsedId,
      voce: voce,
      categoria: String(r[2] || 'Altro').trim(),
      fornitore: String(r[3] || '').trim(),
      importo: round2_(importo),
      frequenza: freq,
      meseInizio: meseInizio,
      giornoAddebito: Math.max(1, Math.min(31, parseInt(r[7], 10) || 1)),
      attivo: attivo,
      equivMensile: equivMensile,
      impattoAnnuo: annuo,
      note: String(r[11] || '').trim(),
      mesi: schedule
    });
  }
  return list;
}

function parseMovementRows_(data) {
  const list = [];
  let maxId = 0;
  for (let i = 0; i < data.length; i++) {
    const rid = Number(data[i][0]);
    if (isFinite(rid) && rid > maxId) maxId = rid;
  }
  let nextSynthId = Math.floor(maxId) + 1;

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    if (!r[0] && !r[1] && !r[6] && !r[9]) continue;
    const dp = parseDateParts_(r[1]);
    const anno = dp ? dp.y : (parseInt(r[2], 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR);
    const mese = dp ? dp.m : Math.max(1, Math.min(12, parseInt(r[3], 10) || 1));
    const tipo = classifyMovementType_(r[4]);
    const parsedId = (r[0] !== '' && r[0] !== null && isFinite(Number(r[0])) && Number(r[0]) > 0)
      ? Number(r[0])
      : nextSynthId++;

    list.push({
      rowIndex: i + 2,
      id: parsedId,
      data: dp ? dp.iso : String(r[1] || ''),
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
  list.sort(compareMovementsDesc_);
  return list;
}

function parseProjectRows_(data, movements) {
  const list = [];
  const movByProj = groupMovementsByProject_(movements);
  let maxId = 0;
  for (let i = 0; i < data.length; i++) {
    const rid = parseInt(String(data[i][0] || '').trim(), 10);
    if (!isNaN(rid) && rid > maxId) maxId = rid;
  }
  let nextSynthId = maxId + 1;

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const idRaw = r[0];
    const nome = String(r[1] || '').trim();
    if (!idRaw && !nome) continue;
    const idStr = String(idRaw !== '' && idRaw !== null ? idRaw : nextSynthId++).trim();
    const dInizio = parseDateParts_(r[4]);
    const dFine = parseDateParts_(r[5]);
    const budEnt = round2_(parseNumber_(r[7]));
    const budSpe = round2_(parseNumber_(r[8]));
    const saldoPrev = round2_(budEnt - budSpe);
    const meseImp = Math.max(1, Math.min(12, parseInt(r[6], 10) || (dInizio ? dInizio.m : 1)));
    // Se il mese di imputazione precede il mese di inizio (es. inizio Dic 2026, imputazione Gen), scala all'anno successivo
    const annoBud = dInizio
      ? (meseImp < dInizio.m ? dInizio.y + 1 : dInizio.y)
      : DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const real = movByProj[idStr];
    const entReali = real ? round2_(real.ent) : 0;
    const speReali = real ? round2_(real.usc) : 0;
    const saldoReale = round2_(entReali - speReali);
    const scostamento = round2_(saldoReale - saldoPrev);
    const esito = computeProjectOutcome_(saldoReale, saldoPrev);

    list.push({
      rowIndex: i + 3,
      id: idStr,
      nome: nome,
      responsabile: String(r[2] || '').trim(),
      stato: String(r[3] || 'In Corso').trim() || 'In Corso',
      dataInizio: dInizio ? dInizio.iso : '',
      dataFine: dFine ? dFine.iso : '',
      meseImputazione: meseImp,
      annoBudget: annoBud,
      budgetEntrate: budEnt,
      budgetSpese: budSpe,
      saldoPrevisto: saldoPrev,
      entrateReali: entReali,
      speseReali: speReali,
      saldoReale: saldoReale,
      scostamento: scostamento,
      esito: esito,
      note: String(r[15] || '').trim(),
      movimentiCount: real ? real.count : 0
    });
  }
  return list;
}


/* ============================================================================
 * BLOCCO C — ANALISI CSV (DURATE >= 48h, REFDATE CACHE, SCADENZE E DEDUPLICA)
 * Sostituisce: getCsvSummaryCached_, analyzeImportCsv_
 * ============================================================================ */

function getCsvSummaryCached_(forceRefresh) {
  const sh = getSheetFlex_('IMPORT_CSV', false);
  if (!sh) return { summary: emptyCsvSummary_(), cacheHit: false };
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { summary: emptyCsvSummary_(), cacheHit: false };

  const todayIso = getTodayRomeParts_().iso;
  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    try {
      const hit = getChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE);
      if (hit && hit._sheetLastRow === lastRow && hit.audit && hit.audit.refDate === todayIso) {
        return { summary: hit, cacheHit: true };
      }
    } catch (e) {}
  }

  const summary = analyzeImportCsv_(sh, lastRow);
  summary._sheetLastRow = lastRow;
  try {
    putChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE, summary, DASH_CONFIG.CSV_CACHE_TTL_SEC);
  } catch (e) {}
  return { summary: summary, cacheHit: false };
}

function analyzeImportCsv_(optSheet, optLastRow) {
  const sh = optSheet || getSheetFlex_('IMPORT_CSV', false);
  if (!sh) return emptyCsvSummary_();
  const lastRow = optLastRow !== undefined ? optLastRow : sh.getLastRow();
  if (lastRow < 2) return emptyCsvSummary_();

  const numCols = Math.min(sh.getLastColumn(), 18);
  if (numCols < 1) return emptyCsvSummary_();

  const allData = sh.getRange(1, 1, lastRow, numCols).getValues();
  const headers = allData[0].map(normalizeKey_);
  const rowCount = allData.length - 1;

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

  const today = getTodayRomeParts_();
  const refDayNum = today.dayNum;
  const refIso = today.iso;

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
  const catCache = {};
  const expiry = {
    expired: { count: 0, val: 0 },
    le30: { count: 0, val: 0 },
    b31_60: { count: 0, val: 0 },
    b61_90: { count: 0, val: 0 },
    gt90: { count: 0, val: 0 },
    noEndDate: { count: 0, val: 0 }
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
  let beyond2027Count = 0;
  let beyond2027Sum = 0;
  const beyond2027Items = [];
  let activeCount = 0;
  let activeValue = 0;
  let minY = 9999;
  let maxY = 0;

  function ensureArr_(obj, yr) {
    let arr = obj[yr];
    if (!arr) {
      arr = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      obj[yr] = arr;
    }
    return arr;
  }

  for (let i = 1; i < allData.length; i++) {
    const r = allData[i];
    const nome = String(r[idx.nome] || '').trim();
    const cognome = String(r[idx.cognome] || '').trim();
    const emailRaw = r[idx.email];
    const email = emailRaw ? String(emailRaw).trim().toLowerCase() : '';
    const abb = String(r[idx.abb] || '').trim();
    const d0 = parseDateParts_(r[idx.dal]);
    const d1 = parseDateParts_(r[idx.al]);
    if (!d0 && !abb && !nome) continue;

    const stato = normalizeKey_(r[idx.stato]);
    const terminato = normalizeKey_(r[idx.terminato]);
    const rawVal = r[idx.valore];

    let val;
    if (typeof rawVal === 'number') {
      val = isNaN(rawVal) ? 0 : rawVal;
    } else {
      const valParsed = parseSmartNumber_(rawVal, false);
      val = valParsed.val;
      if (valParsed.isCorruptedDuration) {
        corruptedCount++;
        if (corruptedSample.length < 5) {
          corruptedSample.push({ row: i + 1, abb: abb, raw: String(rawVal) });
        }
        val = recoverCorruptedDuration_(rawVal);
      }
      if (isNaN(val)) val = 0;
    }

    const d0Iso = d0 ? d0.iso : '';
    const d1Iso = d1 ? d1.iso : '';
    const yr = d0 ? d0.y : 0;
    const m0 = d0 ? (d0.m - 1) : 0;

    let cat = catCache[abb];
    if (cat === undefined) {
      cat = classifyAbbonamento_(abb);
      catCache[abb] = cat;
    }

    // Chiave duplicati esatti normalizzata (case-insensitive + trim)
    const exactKey = nome.toLowerCase() + '|' + cognome.toLowerCase() + '|' + email + '|' +
      abb.toLowerCase() + '|' + d0Iso + '|' + d1Iso + '|' + round2_(val);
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

    if (d0 && d0.dayNum > refDayNum) {
      futureCount++;
      futureSum += val;
      if (futureItems.length < DASH_CONFIG.MAX_FUTURE_AUDIT_ITEMS) {
        futureItems.push({ cliente: (nome + ' ' + cognome).trim(), abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
      }
    }

    if (d1 && d1.y > 2027) {
      beyond2027Count++;
      beyond2027Sum += val;
      if (beyond2027Items.length < DASH_CONFIG.MAX_BEYOND_2027_ITEMS) {
        beyond2027Items.push({ cliente: (nome + ' ' + cognome).trim(), abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
      }
    }

    const cKey = email || ((nome || cognome) ? (nome.toLowerCase() + '|' + cognome.toLowerCase()) : ('__row_' + i));

    if (stato === 'attivo' && terminato === 'nonterminato') {
      activeCount++;
      activeValue += val;
      activeClients[cKey] = true;
      let aCat = activeCat[cat];
      if (!aCat) {
        aCat = { cat: cat, count: 0, val: 0 };
        activeCat[cat] = aCat;
      }
      aCat.count++;
      aCat.val += val;

      if (d1) {
        const diffDays = d1.dayNum - refDayNum;
        if (diffDays < 0) { expiry.expired.count++; expiry.expired.val += val; }
        else if (diffDays <= 30) { expiry.le30.count++; expiry.le30.val += val; }
        else if (diffDays <= 60) { expiry.b31_60.count++; expiry.b31_60.val += val; }
        else if (diffDays <= 90) { expiry.b61_90.count++; expiry.b61_90.val += val; }
        else { expiry.gt90.count++; expiry.gt90.val += val; }
      } else {
        expiry.noEndDate.count++;
        expiry.noEndDate.val += val;
      }
    }

    if (!d0) continue;
    if (yr < minY) minY = yr;
    if (yr > maxY) maxY = yr;

    ensureArr_(dalYM, yr)[m0] += val;
    totalDal += val;

    let ys = yrStats[yr];
    if (!ys) {
      ys = { anno: yr, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
      yrStats[yr] = ys;
      clientSetsByYr[yr] = {};
    }
    ys.nAbb++;
    if (val === 0) ys.zeroRows++;
    else { ys.posCount++; ys.posSum += val; }
    ys.dal += val;
    clientSetsByYr[yr][cKey] = true;

    let cyMap = catYr[cat];
    if (!cyMap) { cyMap = {}; catYr[cat] = cyMap; }
    cyMap[yr] = (cyMap[yr] || 0) + val;

    let yrAbb = abbByYr[yr];
    if (!yrAbb) { yrAbb = {}; abbByYr[yr] = yrAbb; }
    let abbObj = yrAbb[abb];
    if (!abbObj) { abbObj = { nome: abb, count: 0, sum: 0 }; yrAbb[abb] = abbObj; }
    abbObj.count++;
    abbObj.sum += val;

    // Pro-rata competenza DAL–AL in aritmetica intera esatta
    if (val !== 0) {
      if (!d1 || d1.dayNum < d0.dayNum) {
        ensureArr_(compYM, yr)[m0] += val;
        totalComp += val;
        if (yr > 2027) compBeyond2027 += val;
      } else {
        const totalDays = d1.dayNum - d0.dayNum + 1;
        const daily = val / totalDays;
        let cy = d0.y;
        let cm = d0.m;
        const ey = d1.y;
        const em = d1.m;
        while (cy < ey || (cy === ey && cm <= em)) {
          const segStartD = (cy === d0.y && cm === d0.m) ? d0.d : 1;
          const segEndD = (cy === ey && cm === em) ? d1.d : daysInMonth_(cy, cm);
          const portion = daily * (segEndD - segStartD + 1);
          ensureArr_(compYM, cy)[cm - 1] += portion;
          totalComp += portion;
          if (cy > 2027) compBeyond2027 += portion;
          if (cy > maxY) maxY = cy;
          cm++;
          if (cm > 12) { cm = 1; cy++; }
        }
      }
    }
  }

  const years = [];
  if (minY <= maxY) {
    const capYear = Math.min(maxY, 2030);
    for (let y = minY; y <= capYear; y++) {
      years.push(y);
      if (!yrStats[y]) {
        yrStats[y] = { anno: y, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
        clientSetsByYr[y] = {};
      }
      const cArr = compYM[y];
      let cSum = 0;
      if (cArr) {
        for (let m = 0; m < 12; m++) cSum += cArr[m];
      }
      yrStats[y].comp = round2_(cSum);
      yrStats[y].dal = round2_(yrStats[y].dal);
      yrStats[y].clientiUnici = Object.keys(clientSetsByYr[y]).length;
      yrStats[y].ticketMedio = yrStats[y].nAbb ? round2_(yrStats[y].dal / yrStats[y].nAbb) : 0;
      yrStats[y].ticketMedioPos = yrStats[y].posCount ? round2_(yrStats[y].posSum / yrStats[y].posCount) : 0;
    }
  }

  const topAbbYear = {};
  Object.keys(abbByYr).forEach(function(yk) {
    const map = abbByYr[yk];
    const arr = Object.keys(map).map(function(k) {
      const o = map[k];
      return { nome: o.nome, count: o.count, sum: round2_(o.sum), avg: o.count ? round2_(o.sum / o.count) : 0 };
    });
    arr.sort(function(a, b) { return b.sum - a.sum; });
    topAbbYear[yk] = arr.slice(0, 15);
  });

  const zeroTopAbb = Object.keys(zeroAbbCount).map(function(k) {
    return { nome: k, count: zeroAbbCount[k] };
  }).sort(function(a, b) { return b.count - a.count; }).slice(0, 8);

  const activeByCategory = Object.keys(activeCat).map(function(k) {
    return { cat: k, count: activeCat[k].count, val: round2_(activeCat[k].val) };
  }).sort(function(a, b) { return b.val - a.val; });

  Object.keys(dalYM).forEach(function(k) { dalYM[k] = dalYM[k].map(round2_); });
  Object.keys(compYM).forEach(function(k) { compYM[k] = compYM[k].map(round2_); });
  Object.keys(catYr).forEach(function(cat) {
    const m = catYr[cat];
    Object.keys(m).forEach(function(y) { m[y] = round2_(m[y]); });
  });

  return {
    totalRows: rowCount,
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
      beyond2027Count: beyond2027Count,
      beyond2027Sum: round2_(beyond2027Sum),
      beyond2027Items: beyond2027Items,
      activeCount: activeCount,
      activeUniqueClients: Object.keys(activeClients).length,
      activeValue: round2_(activeValue),
      activeByCategory: activeByCategory,
      expiryBuckets: {
        expired: { count: expiry.expired.count, val: round2_(expiry.expired.val) },
        le30: { count: expiry.le30.count, val: round2_(expiry.le30.val) },
        b31_60: { count: expiry.b31_60.count, val: round2_(expiry.b31_60.val) },
        b61_90: { count: expiry.b61_90.count, val: round2_(expiry.b61_90.val) },
        gt90: { count: expiry.gt90.count, val: round2_(expiry.gt90.val) },
        noEndDate: { count: expiry.noEndDate.count, val: round2_(expiry.noEndDate.val) }
      },
      refDate: refIso
    },
    _sheetLastRow: lastRow
  };
}


/* ============================================================================
 * BLOCCO D — MODELLO FINANZIARIO (QUADRATURA EXACTA, CONGUAGLIO YTD, RUN-RATE)
 * Sostituisce: buildFinancialModel_
 * ============================================================================ */

function buildFinancialModel_(csv, params, recurring, movements, projects, targetYear) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1;
  const startYear = Math.min(DASH_CONFIG.FLOW_START_YEAR, tYear);
  const today = getTodayRomeParts_();

  const rawWeights = computeSeasonality_(csv);
  const weightsRounded = normalizeWeightsExact_(rawWeights); // somma ESATTA = 1.0000
  const taxRate = Math.max(0, Math.min(1, Number(params.aliquotaFiscalePct) || 0));
  const growthRate = Math.max(-0.99, Number(params.crescitaBudgetPct) || 0);

  const recMonthly = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < recurring.length; i++) {
    const c = recurring[i];
    if (!c.attivo) continue;
    for (let m = 0; m < 12; m++) recMonthly[m] += c.mesi[m];
  }
  const recMonthlyR = recMonthly.map(round2_);
  let recAnnualTotal = 0;
  for (let m = 0; m < 12; m++) recAnnualTotal += recMonthlyR[m];
  recAnnualTotal = round2_(recAnnualTotal);

  const movByYM = {};
  for (let i = 0; i < movements.length; i++) {
    const m = movements[i];
    const k = m.anno + '-' + m.mese;
    let b = movByYM[k];
    if (!b) {
      b = { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
      movByYM[k] = b;
    }
    if (m.tipo === 'Entrata') {
      b.ent += m.importo;
      if (!m.idProgetto) b.entNonProj += m.importo;
    } else {
      b.usc += m.importo;
      if (m.ricorrenteRef) b.uscRic += m.importo;
      else {
        b.uscNonRic += m.importo;
        if (!m.idProgetto) b.uscNonProj += m.importo;
      }
    }
  }

  const projBudByYM = {};
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const k = (p.annoBudget || tYear) + '-' + (p.meseImputazione || 1);
    let pb = projBudByYM[k];
    if (!pb) { pb = { ent: 0, spe: 0 }; projBudByYM[k] = pb; }
    pb.ent += p.budgetEntrate;
    pb.spe += p.budgetSpese;
  }

  // Run-rate dinamico in base alla data corrente e alla completezza di dicembre
  const baseArr = csv.dalByYearMonth[String(baseYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  let baseFullYear = 0;
  for (let m = 0; m < 12; m++) baseFullYear += baseArr[m] || 0;
  let runRateStag = round2_(baseFullYear);

  if (baseYear < today.y) {
    if ((baseArr[11] || 0) <= 0) {
      let baseJanNov = 0;
      for (let m = 0; m < 11; m++) baseJanNov += baseArr[m] || 0;
      const decW = rawWeights[11] > 0 && rawWeights[11] < 0.9 ? rawWeights[11] : (1 / 12);
      runRateStag = round2_(Math.max(baseFullYear, baseJanNov / (1 - decW)));
    }
  } else if (baseYear === today.y) {
    const completedMonths = today.m - 1;
    if (completedMonths >= 1) {
      let partialYtd = 0;
      let partialW = 0;
      for (let m = 0; m < completedMonths; m++) {
        partialYtd += baseArr[m] || 0;
        partialW += rawWeights[m] || 0;
      }
      if (partialW > 0.05 && partialW < 1) {
        runRateStag = round2_(Math.max(baseFullYear, partialYtd / partialW));
      }
    }
  }

  const budgetRicaviTotal = round2_(runRateStag * (1 + growthRate));
  const budRicMonthly = allocateBudgetRounded_(budgetRicaviTotal, rawWeights);
  const dalTargetArr = csv.dalByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  const compTargetArr = csv.compByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];

  const flowRows = [];
  let cassaCum = round2_(params.cassaIniziale);
  let cassaFineBaseYear = cassaCum;

  for (let yr = startYear; yr <= tYear; yr++) {
    const isBudgetYear = (yr >= tYear);
    const applyRecurring = (yr >= DASH_CONFIG.RECURRING_START_YEAR);
    const dalArr = csv.dalByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];
    const compArr = csv.compByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];

    let ytdMargine = 0;
    let ytdTasse = 0;

    for (let m = 1; m <= 12; m++) {
      const ymKey = yr + '-' + m;
      const mov = movByYM[ymKey] || { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
      const pb = projBudByYM[ymKey] || { ent: 0, spe: 0 };

      const ricDal = round2_(dalArr[m - 1] || 0);
      const ricComp = round2_(compArr[m - 1] || 0);
      const movEntTot = round2_(mov.ent);
      const movEntNonProj = round2_(mov.entNonProj);
      const movUscTot = round2_(mov.usc);
      const movUscNonProj = round2_(mov.uscNonProj);
      const movUscRic = round2_(mov.uscRic);

      const recEff = applyRecurring ? recMonthlyR[m - 1] : 0;
      const recGap = Math.max(0, round2_(recEff - movUscRic));
      const recOverrun = Math.max(0, round2_(movUscRic - recEff));
      const recBudPlusOverrun = round2_(recEff + recOverrun); // === Math.max(recEff, movUscRic)

      const entProjBud = isBudgetYear ? round2_(pb.ent) : 0;
      const uscProjBud = isBudgetYear ? round2_(pb.spe) : 0;

      // Consuntivo puro (invariante: ricDal + movEntTot === entCassaCons; recGap + movUscTot === uscCassaCons)
      const entCassaCons = round2_(ricDal + movEntTot);
      const uscCassaCons = round2_(recGap + movUscTot);
      const margineCassaCons = round2_(entCassaCons - uscCassaCons);

      // Previsionale / Misto (colonne esposte strettamente additive!)
      const budRicMese = isBudgetYear ? budRicMonthly[m - 1] : ricDal;
      const entPrev = isBudgetYear ? round2_(budRicMese + entProjBud + movEntNonProj) : entCassaCons;
      const uscPrev = isBudgetYear ? round2_(recBudPlusOverrun + uscProjBud + movUscNonProj) : uscCassaCons;
      const marginePrev = round2_(entPrev - uscPrev);

      // Competenza CE
      const entCE = round2_(ricComp + movEntTot);
      const margineCE = round2_(entCE - uscCassaCons);

      // Tassazione con conguaglio progressivo YTD (compensa perdite infrannuali)
      ytdMargine = round2_(ytdMargine + marginePrev);
      const targetYtdTax = ytdMargine > 0 ? round2_(ytdMargine * taxRate) : 0;
      const tasse = round2_(targetYtdTax - ytdTasse);
      ytdTasse = round2_(ytdTasse + tasse);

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
        altreEntrateManuali: isBudgetYear ? movEntNonProj : movEntTot,
        altreEntrateManualiTotali: movEntTot,
        entrateProgettiBudget: entProjBud,
        totaleEntrateCassa: entCassaCons,
        totaleEntratePreviste: entPrev,
        costiRicorrenti: isBudgetYear ? recBudPlusOverrun : recGap,
        costiRicorrentiPiano: recEff,
        ricorrenteOverrun: recOverrun,
        recGap: recGap,
        usciteManuali: isBudgetYear ? movUscNonProj : movUscTot,
        usciteManualiTotali: movUscTot,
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
  }

  // Budget targetYear allineato al centesimo con flowRows(tYear)
  const budgetRows = [];
  let cassaCumBud = cassaFineBaseYear;
  let ytdMargBud = 0;
  let ytdTaxBud = 0;
  const applyRecTarget = (tYear >= DASH_CONFIG.RECURRING_START_YEAR);

  for (let m = 1; m <= 12; m++) {
    const k = tYear + '-' + m;
    const mov = movByYM[k] || { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
    const pb = projBudByYM[k] || { ent: 0, spe: 0 };
    const quota = weightsRounded[m - 1];
    const ricBud = budRicMonthly[m - 1];
    const giaContrDal = round2_(dalTargetArr[m - 1] || 0);
    const gapVendite = round2_(ricBud - giaContrDal);
    const compContr = round2_(compTargetArr[m - 1] || 0);
    const entProj = round2_(pb.ent);
    const entExtra = round2_(mov.entNonProj);
    const totEnt = round2_(ricBud + entProj + entExtra);

    const recEff = applyRecTarget ? recMonthlyR[m - 1] : 0;
    const recOverrun = Math.max(0, round2_(mov.uscRic - recEff));
    const recM = round2_(recEff + recOverrun);
    const speProj = round2_(pb.spe);
    const uscExtra = round2_(mov.uscNonProj);
    const totUsc = round2_(recM + speProj + uscExtra);

    const margineOp = round2_(totEnt - totUsc);
    ytdMargBud = round2_(ytdMargBud + margineOp);
    const targetYtdTaxBud = ytdMargBud > 0 ? round2_(ytdMargBud * taxRate) : 0;
    const tasse = round2_(targetYtdTaxBud - ytdTaxBud);
    ytdTaxBud = round2_(ytdTaxBud + tasse);

    const netto = round2_(margineOp - tasse);
    cassaCumBud = round2_(cassaCumBud + netto);

    budgetRows.push({
      meseNum: m,
      meseNome: MESI_IT[m - 1],
      quotaPct: quota,
      ricaviBudgetDal: ricBud,
      giaContrattualizzatiDal: giaContrDal,
      gapNuoveVendite: gapVendite,
      compContrattualizzata: compContr,
      altreEntrateProgetti: entProj,
      altreEntrateManualiNonProj: entExtra,
      totaleEntrate: totEnt,
      costiRicorrenti: recM,
      costiRicorrentiPiano: recEff,
      ricorrenteOverrun: recOverrun,
      speseProgetti: speProj,
      usciteManualiNonProj: uscExtra,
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
    seasonalityWeights: weightsRounded,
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
 * BLOCCO E — SCRITTURA CRUD PROTETTA & CLAMP PARAMETRI
 * Sostituisce: saveConfigParams, deleteRecurringCost, deleteProject,
 *              saveCashMovement, deleteCashMovement, generaMovimentiDaRicorrenti
 * (in saveRecurringCost e saveProject sostituire solo la riga giorno/tipo se presenti)
 * ============================================================================ */

function saveConfigParams(params) {
  return withLock_(function() {
    const startMs = Date.now();
    const pIn = params || {};
    const tYear = parseInt(pIn.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const current = readConfigParams_();
    const merged = {
      cassaIniziale: (pIn.cassaIniziale !== undefined && pIn.cassaIniziale !== null && pIn.cassaIniziale !== '')
        ? round2_(parseNumber_(pIn.cassaIniziale))
        : current.cassaIniziale,
      crescitaBudgetPct: (pIn.crescitaBudgetPct !== undefined && pIn.crescitaBudgetPct !== null && pIn.crescitaBudgetPct !== '')
        ? parsePercent_(pIn.crescitaBudgetPct, current.crescitaBudgetPct, -0.99, 10)
        : current.crescitaBudgetPct,
      aliquotaFiscalePct: (pIn.aliquotaFiscalePct !== undefined && pIn.aliquotaFiscalePct !== null && pIn.aliquotaFiscalePct !== '')
        ? parsePercent_(pIn.aliquotaFiscalePct, current.aliquotaFiscalePct, 0, 1)
        : current.aliquotaFiscalePct,
      sogliaCassaMinima: (pIn.sogliaCassaMinima !== undefined && pIn.sogliaCassaMinima !== null && pIn.sogliaCassaMinima !== '')
        ? round2_(parseNumber_(pIn.sogliaCassaMinima))
        : current.sogliaCassaMinima
    };

    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, merged, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, merged, projects, model, tYear, {
      flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, merged, recurring, movements, projects, model, startMs, csvRes.cacheHit, pIn.omitCsv === true);
  });
}

function deleteRecurringCost(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const numId = (id === '' || id === null || id === undefined) ? NaN : Number(id);

    const sh = getSheetFlex_('RICORRENTI', false);
    let rawRows = [];
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 3) {
        rawRows = sh.getRange(3, 1, lastRow - 2, 24).getValues();
        if (isFinite(numId) && numId > 0) {
          for (let i = 0; i < rawRows.length; i++) {
            const cellRaw = rawRows[i][0];
            if (cellRaw === '' || cellRaw === null) continue;
            if (Number(cellRaw) === numId) {
              sh.deleteRow(i + 3);
              rawRows.splice(i, 1);
              deleted = true;
              break;
            }
          }
        }
      }
    }

    const recurring = parseRecurringRows_(rawRows);
    if (sh && deleted) writeRecurringTotalsRowOnly_(sh, recurring, false);

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

function deleteProject(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const idStr = (id === null || id === undefined) ? '' : String(id).trim();

    const sh = getSheetFlex_('PROGETTI', false);
    let rawRows = [];
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 3) {
        rawRows = sh.getRange(3, 1, lastRow - 2, 16).getValues();
        if (idStr) {
          for (let i = 0; i < rawRows.length; i++) {
            const cellId = String(rawRows[i][0] || '').trim();
            if (cellId && cellId === idStr) {
              sh.deleteRow(i + 3);
              rawRows.splice(i, 1);
              deleted = true;
              break;
            }
          }
        }
      }
    }

    const movements = readCashMovements_();
    const projects = parseProjectRows_(rawRows, movements);
    if (sh && deleted) writeProjectTotalsRowOnly_(sh, projects, false);

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

function saveCashMovement(item) {
  return withLock_(function() {
    const startMs = Date.now();
    const inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureMovementHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];

    let id = inp.id ? parseInt(inp.id, 10) : 0;
    if (!isFinite(id) || id < 0) id = 0;
    let targetRow = 0;
    let targetIdx = -1;
    let maxId = 0;
    let oldProjId = '';

    for (let i = 0; i < rawRows.length; i++) {
      const rid = Number(rawRows[i][0]) || 0;
      if (rid > maxId) maxId = rid;
      if (id && rid === id) {
        targetRow = i + 2;
        targetIdx = i;
        oldProjId = rawRows[i][8] !== '' && rawRows[i][8] !== null ? String(rawRows[i][8]).trim() : '';
      }
    }

    if (!targetRow) {
      id = id || (maxId + 1);
      targetIdx = rawRows.length;
      targetRow = Math.max(2, lastRow + 1);
    }

    const dp = parseDateParts_(inp.data) || parseDateParts_(getTodayRomeParts_().iso);
    const tipo = classifyMovementType_(inp.tipo);
    const importo = round2_(Math.abs(parseNumber_(inp.importo)));
    const newProjId = inp.idProgetto !== undefined && inp.idProgetto !== null ? String(inp.idProgetto).trim() : '';

    const rowData = [
      id, dp.iso, dp.y, dp.m, tipo,
      String(inp.categoria || 'Altro').trim(),
      String(inp.descrizione || '').trim(),
      String(inp.controparte || '').trim(),
      newProjId, importo,
      String(inp.metodoPagamento || '').trim(),
      String(inp.statoPagamento || 'Pagato').trim(),
      inp.ricorrenteRef !== undefined && inp.ricorrenteRef !== null ? String(inp.ricorrenteRef).trim() : '',
      String(inp.note || '').trim()
    ];

    sh.getRange(targetRow, 1, 1, 14).setValues([rowData]);
    if (targetRow > lastRow) {
      sh.getRange(targetRow, 2).setNumberFormat('yyyy-mm-dd');
      sh.getRange(targetRow, 10).setNumberFormat('#,##0.00');
    }

    rawRows[targetIdx] = rowData;
    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);

    const affectedProjIds = [];
    if (oldProjId) affectedProjIds.push(oldProjId);
    if (newProjId && newProjId !== oldProjId) affectedProjIds.push(newProjId);
    if (affectedProjIds.length > 0) {
      const shProj = getSheetFlex_('PROGETTI', false);
      if (shProj) refreshProjectRollupsSelective_(shProj, projects, affectedProjIds, false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, inp.omitCsv === true);
  });
}

function deleteCashMovement(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const numId = (id === '' || id === null || id === undefined) ? NaN : Number(id);

    const sh = getSheetFlex_('MOVIMENTI', false);
    let rawRows = [];
    let oldProjId = '';
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 2) {
        rawRows = sh.getRange(2, 1, lastRow - 1, 14).getValues();
        if (isFinite(numId) && numId > 0) {
          for (let i = 0; i < rawRows.length; i++) {
            const cellRaw = rawRows[i][0];
            if (cellRaw === '' || cellRaw === null) continue;
            if (Number(cellRaw) === numId) {
              oldProjId = rawRows[i][8] !== '' && rawRows[i][8] !== null ? String(rawRows[i][8]).trim() : '';
              sh.deleteRow(i + 2);
              rawRows.splice(i, 1);
              deleted = true;
              break;
            }
          }
        }
      }
    }

    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);

    if (deleted && oldProjId) {
      const shProj = getSheetFlex_('PROGETTI', false);
      if (shProj) refreshProjectRollupsSelective_(shProj, projects, [oldProjId], false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

function generaMovimentiDaRicorrenti(anno, mese, statoPagamento, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const yr = parseInt(anno, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const ms = Math.max(1, Math.min(12, parseInt(mese, 10) || 1));
    const tYear = parseInt(targetYear, 10) || yr;
    const stato = statoPagamento || 'Previsto';

    const recurring = readRecurringCosts_();
    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureMovementHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];

    const existingKeys = {};
    let maxId = 0;
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const rid = Number(r[0]) || 0;
      if (rid > maxId) maxId = rid;
      const ricRef = r[12] !== '' && r[12] !== null ? String(r[12]).trim() : '';
      if (ricRef) {
        const dp = parseDateParts_(r[1]);
        const my = dp ? dp.y : (parseInt(r[2], 10) || 0);
        const mm = dp ? dp.m : (parseInt(r[3], 10) || 0);
        existingKeys[ricRef + '|' + my + '|' + mm] = true;
      }
    }

    const maxDay = daysInMonth_(yr, ms);
    const newRows = [];
    for (let i = 0; i < recurring.length; i++) {
      const c = recurring[i];
      if (!c.attivo) continue;
      const amt = c.mesi[ms - 1] || 0;
      if (amt <= 0) continue;
      const key = String(c.id) + '|' + yr + '|' + ms;
      if (existingKeys[key]) continue;
      maxId++;
      const day = Math.max(1, Math.min(c.giornoAddebito || 1, maxDay));
      const dtStr = formatIsoYMD_(yr, ms, day);
      const newRow = [
        maxId, dtStr, yr, ms, 'Uscita', c.categoria || 'Costi Ricorrenti',
        c.voce, c.fornitore || '', '', round2_(amt), '', stato, String(c.id),
        'Generato da costo ricorrente (' + c.frequenza + ')'
      ];
      newRows.push(newRow);
      rawRows.push(newRow);
    }

    if (newRows.length > 0) {
      const startRow = Math.max(2, lastRow + 1);
      sh.getRange(startRow, 1, newRows.length, 14).setValues(newRows);
      sh.getRange(startRow, 2, newRows.length, 1).setNumberFormat('yyyy-mm-dd');
      sh.getRange(startRow, 10, newRows.length, 1).setNumberFormat('#,##0.00');
    }

    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);
    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (newRows.length > 0) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true, budget: true, kpi: true, stagionalita: false, ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return {
      createdCount: newRows.length,
      data: buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true)
    };
  });
}


/* ============================================================================
 * BLOCCO F — IMPORT CSV CON RIMAPPAGGIO COLONNE SICURO
 * Sostituisce: importCsvRows
 * ============================================================================ */

function importCsvRows(csvText, mode, targetYear) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    if (!csvText || !String(csvText).trim()) {
      throw new Error('File CSV vuoto o non valido.');
    }
    const cleanText = String(csvText).replace(/^\uFEFF/, '');
    const firstLine = cleanText.split(/\r?\n/, 1)[0] || '';
    const delimiter = (firstLine.split(';').length >= firstLine.split(',').length) ? ';' : ',';
    const parsed = Utilities.parseCsv(cleanText, delimiter);

    if (!parsed || parsed.length < 2) {
      throw new Error('Il file CSV non contiene righe dati oltre all\'intestazione.');
    }

    const stdHeaders = [
      'NOME','COGNOME','SESSO','EMAIL','TELEFONO','PREFISSO','CELLULARE',
      'RAGIONE SOCIALE','ABBONAMENTO','DAL','AL','STATO','ESAURITO',
      'RESTANTI','FUTURE','TERMINATO','STAFF','VALORE'
    ];
    const stdKeys = stdHeaders.map(normalizeKey_);
    const hNorm = parsed[0].map(function(h) { return normalizeKey_(String(h || '').trim()); });
    const hasKnownHeaders = hNorm.indexOf('dal') !== -1 || hNorm.indexOf('valore') !== -1 || hNorm.indexOf('abbonamento') !== -1;

    // Rimappaggio sicuro verso l'ordine canonico stdHeaders (evita spostamenti o sforamenti oltre 18 colonne)
    const srcColMap = stdKeys.map(function(k, sIdx) {
      const found = hNorm.indexOf(k);
      if (found !== -1) return found;
      return hasKnownHeaders ? -1 : sIdx;
    });

    const outRows = [];
    for (let i = 1; i < parsed.length; i++) {
      const r = parsed[i];
      if (!r || r.length < 3) continue;
      let hasText = false;
      for (let c = 0; c < r.length; c++) {
        if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== '') { hasText = true; break; }
      }
      if (!hasText) continue;

      const row = new Array(18).fill('');
      for (let sIdx = 0; sIdx < 18; sIdx++) {
        const srcIdx = srcColMap[sIdx];
        if (srcIdx >= 0 && srcIdx < r.length) {
          row[sIdx] = String(r[srcIdx] === undefined || r[srcIdx] === null ? '' : r[srcIdx]).trim();
        }
      }
      const d0 = parseDateParts_(row[9]);
      const d1 = parseDateParts_(row[10]);
      row[9] = d0 ? d0.iso : row[9];
      row[10] = d1 ? d1.iso : row[10];
      row[17] = round2_(parseNumber_(row[17]));
      outRows.push(row);
    }

    const sh = getSheetFlex_('IMPORT_CSV', true);
    let importedCount = 0;
    let skippedCount = 0;
    let newLastRow = sh.getLastRow();

    if (mode === 'append' && newLastRow >= 2) {
      const shCols = Math.max(18, sh.getLastColumn());
      const existingHeader = sh.getRange(1, 1, 1, shCols).getValues()[0].map(normalizeKey_);
      const eIdx = {
        nome: findCol_(existingHeader, ['nome'], 0),
        cognome: findCol_(existingHeader, ['cognome'], 1),
        email: findCol_(existingHeader, ['email'], 3),
        abb: findCol_(existingHeader, ['abbonamento'], 8),
        dal: findCol_(existingHeader, ['dal'], 9),
        al: findCol_(existingHeader, ['al'], 10),
        valore: findCol_(existingHeader, ['valore'], 17)
      };

      const existing = sh.getRange(2, 1, newLastRow - 1, shCols).getValues();
      const seen = {};
      for (let i = 0; i < existing.length; i++) {
        const er = existing[i];
        const ed0 = parseDateParts_(er[eIdx.dal]);
        const ed1 = parseDateParts_(er[eIdx.al]);
        const ev = round2_(parseNumber_(er[eIdx.valore]));
        const key = String(er[eIdx.nome] || '').trim().toLowerCase() + '|' +
          String(er[eIdx.cognome] || '').trim().toLowerCase() + '|' +
          String(er[eIdx.email] || '').trim().toLowerCase() + '|' +
          String(er[eIdx.abb] || '').trim().toLowerCase() + '|' +
          (ed0 ? ed0.iso : String(er[eIdx.dal] || '').trim()) + '|' +
          (ed1 ? ed1.iso : String(er[eIdx.al] || '').trim()) + '|' + ev;
        seen[key] = true;
      }

      const toAppend = [];
      for (let i = 0; i < outRows.length; i++) {
        const nr = outRows[i];
        const key = nr[0].toLowerCase() + '|' + nr[1].toLowerCase() + '|' +
          nr[3].toLowerCase() + '|' + nr[8].toLowerCase() + '|' +
          nr[9] + '|' + nr[10] + '|' + nr[17];
        if (seen[key]) { skippedCount++; continue; }
        seen[key] = true;

        // Adatta la riga all'ordine colonne effettivo del foglio esistente
        const mapped = new Array(shCols).fill('');
        for (let sIdx = 0; sIdx < 18; sIdx++) {
          const dst = existingHeader.indexOf(stdKeys[sIdx]);
          if (dst !== -1) mapped[dst] = nr[sIdx];
          else if (!hasKnownHeaders && sIdx < shCols) mapped[sIdx] = nr[sIdx];
        }
        toAppend.push(mapped);
      }

      if (toAppend.length > 0) {
        const startRow = newLastRow + 1;
        sh.getRange(startRow, eIdx.dal + 1, toAppend.length, 1).setNumberFormat('@');
        sh.getRange(startRow, eIdx.al + 1, toAppend.length, 1).setNumberFormat('@');
        sh.getRange(startRow, eIdx.valore + 1, toAppend.length, 1).setNumberFormat('0.00');
        sh.getRange(startRow, 1, toAppend.length, shCols).setValues(toAppend);
        sh.getRange(startRow, eIdx.valore + 1, toAppend.length, 1).setNumberFormat('0.00');
        newLastRow += toAppend.length;
      }
      importedCount = toAppend.length;
    } else {
      sh.clearContents();
      sh.getRange(1, 1, 1, 18).setValues([stdHeaders]);
      if (outRows.length > 0) {
        sh.getRange(2, 10, outRows.length, 2).setNumberFormat('@');
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
        sh.getRange(2, 1, outRows.length, 18).setValues(outRows);
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
      }
      importedCount = outRows.length;
      newLastRow = outRows.length + 1;
    }

    clearCsvCache_();
    const csv = analyzeImportCsv_(sh, newLastRow);
    csv._sheetLastRow = newLastRow;
    try {
      putChunkedCache_(CacheService.getScriptCache(), DASH_CONFIG.CSV_CACHE_BASE, csv, DASH_CONFIG.CSV_CACHE_TTL_SEC);
    } catch (e) {}

    const params = readConfigParams_();
    const recurring = readRecurringCosts_();
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true, budget: true, kpi: true, stagionalita: true, ricaviStorici: true
    }, true);

    clearDashboardCache();
    return {
      importedCount: importedCount,
      skippedCount: skippedCount,
      mode: mode || 'replace',
      data: buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, false, false)
    };
  });
}


/* ============================================================================
 * BLOCCO G — SINCRONIZZAZIONE FOGLI RIEPILOGO (FORMULE, FORMATI E RICONCILIAZIONE)
 * Sostituisce: writeProjectTotalsRowOnly_, writeSummarySheets_
 * ============================================================================ */

function writeProjectTotalsRowOnly_(sh, projects, applyFormats) {
  const tot = sumProjectsTotals_(projects);
  const totScost = round2_(tot.saldoReale - tot.saldoPrevisto);
  const totEsito = computeProjectOutcome_(tot.saldoReale, tot.saldoPrevisto);
  sh.getRange(2, 1, 1, 16).setValues([[
    'TOTALE PROGETTI','','','','','','',
    tot.budgetEntrate, tot.budgetSpese, tot.saldoPrevisto,
    tot.entrateReali, tot.speseReali, tot.saldoReale,
    totScost, totEsito, ''
  ]]);
  if (applyFormats) {
    sh.getRange(2, 8, 1, 7).setNumberFormat('#,##0.00');
  }
}

function writeSummarySheets_(csv, params, projects, model, targetYear, targets, forceFormats) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1;
  const prevYear = tYear - 2;

  // 1. Flusso Cassa CE (colonne rigorosamente additive rispetto ai totali)
  if (targets.flusso) {
    const shFlusso = getSheetFlex_('FLUSSO', true);
    const flussoMatrix = [[
      'Periodo','Anno','Mese_Num','Mese_Nome','Ricavi_Abb_DAL','Ricavi_Abb_Competenza',
      'Altre_Entrate_e_Progetti','Totale_Entrate_Cassa','Costi_Ricorrenti_Netti','Uscite_Manuali_Cassa',
      'Uscite_Progetti_Budget','Totale_Uscite_Cassa','Margine_Cassa_Mensile','Margine_CE_Competenza',
      'Tasse_Stimate_YTD','Cassa_Cumulata','Scostamento_vs_Soglia','Stato_Mese'
    ]];
    for (let i = 0; i < model.flowRows.length; i++) {
      const r = model.flowRows[i];
      flussoMatrix.push([
        r.periodo, r.anno, r.meseNum, r.meseNome,
        r.isBudget ? r.ricaviBudgetDal : r.ricaviDal,
        r.ricaviComp,
        r.isBudget ? round2_(r.entrateProgettiBudget + r.altreEntrateManuali) : r.altreEntrateManuali,
        r.totaleEntratePreviste, r.costiRicorrenti, r.usciteManuali,
        r.usciteProgettiBudget, r.totaleUscitePreviste,
        r.margineCassa, r.margineCE, r.tasseStimate,
        r.cassaCumulata, r.scostamentoSoglia, r.stato
      ]);
    }
    writeMatrixSmart_(shFlusso, flussoMatrix, 18, function(sh, nRows) {
      if (nRows > 1) sh.getRange(2, 5, nRows - 1, 13).setNumberFormat('#,##0.00');
    }, forceFormats, true);
  }

  // 2. Budget anno target (riconciliato al centesimo con Flusso Cassa CE)
  if (targets.budget) {
    const shBud = getSheetFlex_('BUDGET', true);
    const budMatrix = [
      ['BUDGET PREVISIONALE ' + tYear + ' - CONTO ECONOMICO E CASSA MENSILE', '', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['Run-Rate FY' + model.baseYear + ' (EUR)', model.runRateBaseYear, 'Crescita ' + tYear + ' %', params.crescitaBudgetPct, 'Budget Ricavi ' + tYear, model.budgetRicaviTotal, 'Cassa Iniziale ' + tYear, model.cassaInizialeTarget, '', '', '', '', '', ''],
      ['Voce'].concat(MESI_BREVE_IT).concat(['Totale'])
    ];

    function pushBudRow_(label, key, isPct, isEndBal) {
      const arr = [];
      let sum = 0;
      for (let m = 0; m < 12; m++) {
        const v = model.budgetRows[m][key];
        arr.push(v);
        sum += v;
      }
      budMatrix.push([label].concat(arr).concat([isPct ? round4_(sum) : (isEndBal ? arr[11] : round2_(sum))]));
    }
    pushBudRow_('Quota Stagionalità % (2022–2025)', 'quotaPct', true, false);
    pushBudRow_('Ricavi Abbonamenti Budget ' + tYear + ' (DAL)', 'ricaviBudgetDal', false, false);
    pushBudRow_('Ricavi Già Contrattualizzati ' + tYear + ' (DAL)', 'giaContrattualizzatiDal', false, false);
    pushBudRow_('Gap da Coprire con Nuove Vendite', 'gapNuoveVendite', false, false);
    pushBudRow_('Ricavi Competenza Contrattualizzati (Pro-Rata)', 'compContrattualizzata', false, false);
    pushBudRow_('Altre Entrate da Progetti Previste', 'altreEntrateProgetti', false, false);
    pushBudRow_('Altre Entrate Manuali Extra-Progetto', 'altreEntrateManualiNonProj', false, false);
    pushBudRow_('Totale Entrate Previste ' + tYear, 'totaleEntrate', false, false);
    pushBudRow_('Costi Ricorrenti Previsti (incl. overrun)', 'costiRicorrenti', false, false);
    pushBudRow_('Spese da Progetti Previste', 'speseProgetti', false, false);
    pushBudRow_('Altre Uscite Manuali Extra-Progetto', 'usciteManualiNonProj', false, false);
    pushBudRow_('Totale Uscite Previste ' + tYear, 'totaleUscite', false, false);
    pushBudRow_('Margine Operativo Mensile Previsto', 'margineOperativo', false, false);
    pushBudRow_('Tasse Stimate (Conguaglio YTD)', 'tasseStimate', false, false);
    pushBudRow_('Flusso di Cassa Netto Previsto', 'flussoNetto', false, false);
    pushBudRow_('Cassa Cumulata Prevista', 'cassaCumulata', false, true);

    writeMatrixSmart_(shBud, budMatrix, 14, function(sh, nRows) {
      sh.getRange(2, 2).setNumberFormat('#,##0.00');
      sh.getRange(2, 4).setNumberFormat('0.00%');
      sh.getRange(2, 6).setNumberFormat('#,##0.00');
      sh.getRange(2, 8).setNumberFormat('#,##0.00');
      sh.getRange(4, 2, 1, 13).setNumberFormat('0.00%');
      sh.getRange(5, 2, nRows - 4, 13).setNumberFormat('#,##0.00');
    }, forceFormats, true);
  }

  // 3. Dashboard KPI (A1:D27 con formati completi anche in colonna C)
  if (targets.kpi) {
    const shKpi = getSheetFlex_('KPI', true);
    const yPrev = csv.byYearStats[prevYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yBase = csv.byYearStats[baseYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yTarget = csv.byYearStats[tYear] || { dal: 0, comp: 0 };
    let cBaseEnd = 0;
    for (let i = 0; i < model.flowRows.length; i++) {
      const fr = model.flowRows[i];
      if (fr.anno === baseYear && fr.meseNum === 12) { cBaseEnd = fr.cassaCumulata; break; }
    }
    const cTargetEnd = (model.budgetRows[11] || {}).cassaCumulata || 0;
    const projTot = sumProjectsTotals_(projects);
    const expExpired = (csv.audit.expiryBuckets.expired || { count: 0 }).count;

    const kpiBlock = [
      ['PARAMETRI CONFIGURABILI', 'Valore', 'Note', ''],
      ['Cassa Iniziale (01/01/2025)', params.cassaIniziale, 'Saldo iniziale editabile (EUR)', ''],
      ['Crescita Ricavi Budget ' + tYear + ' %', params.crescitaBudgetPct, 'Driver crescita su Run-Rate ' + baseYear, ''],
      ['Aliquota Fiscale Stimata %', params.aliquotaFiscalePct, 'Impatto fiscale con conguaglio YTD', ''],
      ['Soglia Alert Cassa Minima (EUR)', params.sogliaCassaMinima, 'Soglia minima di liquidità', ''],
      ['Run-Rate Stagionalizzato FY' + baseYear, model.runRateBaseYear, 'Stima automatica FY' + baseYear + ' (dinamica per data)', ''],
      ['ALERT AUDIT CSV (' + csv.audit.refDate + ')', 'Metrica', 'Dettaglio Riconciliazione', ''],
      ['Righe Duplicate Esatte', csv.audit.duplicateCount, 'Somma € ' + round2_(csv.audit.duplicateSum), ''],
      ['Righe con Valore €0,00', csv.audit.zeroCount, 'Inclusi omaggi, Drop In e Gift', ''],
      ['Righe con Data DAL Futura', csv.audit.futureCount, 'Valore € ' + round2_(csv.audit.futureSum), ''],
      ['Contratti Attivi', csv.audit.activeCount, csv.audit.activeUniqueClients + ' clienti | € ' + csv.audit.activeValue + ' (' + expExpired + ' scad., ' + csv.audit.expiryBuckets.le30.count + ' <=30gg)', ''],
      ['Residuo Competenza 2028+', csv.compBeyond2027, 'Quota pro-rata oltre 2027', ''],
      ['Celle VALORE corrotte (Durata)', csv.corruptedDurationCount, csv.corruptedDurationCount ? 'Usare Importa CSV nella Web App!' : 'OK - tutte numeriche', ''],
      ['QUADRO KPI RIEPILOGATIVO', 'Valore', 'Confronto / Target', 'Fonte / Stato'],
      ['Ricavi Storici Totali CSV (DAL)', csv.totalDal, csv.totalComp, 'Quadratura diff: € ' + round2_(csv.totalDal - csv.totalComp)],
      ['Ricavi ' + prevYear + ' (DAL)', yPrev.dal, yPrev.nAbb, yPrev.clientiUnici + ' clienti unici'],
      ['Ricavi ' + baseYear + ' Consuntivo (DAL)', yBase.dal, yPrev.dal ? round4_(yBase.dal / yPrev.dal - 1) : 0, yBase.nAbb + ' abb. | ' + yBase.clientiUnici + ' clienti'],
      ['Ricavi ' + baseYear + ' Competenza Pro-Rata', yBase.comp, yPrev.comp ? round4_(yBase.comp / yPrev.comp - 1) : 0, 'Pro-rata DAL–AL'],
      ['Stima FY' + baseYear + ' Stagionalizzata', model.runRateBaseYear, yPrev.dal ? round4_(model.runRateBaseYear / yPrev.dal - 1) : 0, 'Stima dinamica su mesi conclusi'],
      ['Budget Ricavi ' + tYear + ' (DAL)', model.budgetRicaviTotal, params.crescitaBudgetPct, 'Target su Run-Rate ' + baseYear],
      ['Ricavi Contrattualizzati ' + tYear + ' (Comp.)', yTarget.comp || 0, model.budgetRicaviTotal ? round4_((yTarget.comp || 0) / model.budgetRicaviTotal) : 0, 'Copertura da contratti attivi'],
      ['Ticket Medio ' + baseYear + ' (Positivo)', yBase.ticketMedioPos, yPrev.ticketMedioPos, 'vs ' + prevYear],
      ['Valore Contratti Attivi', csv.audit.activeValue, csv.audit.activeCount, 'Contratti attivi non terminati'],
      ['Costi Ricorrenti Annui Stimati', model.recAnnualTotal, round2_(model.recAnnualTotal / 12), 'Equivalente mensile in col. C (attivi dal 2026)'],
      ['Saldo Progetti (Previsto vs Reale)', projTot.saldoPrevisto, projTot.saldoReale, projects.length + ' progetti registrati'],
      ['Cassa Cumulata Fine ' + baseYear, cBaseEnd, params.sogliaCassaMinima, cBaseEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia'],
      ['Cassa Cumulata Prevista Fine ' + tYear, cTargetEnd, round2_(cTargetEnd - cBaseEnd), cTargetEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia']
    ];
    writeMatrixSmart_(shKpi, kpiBlock, 4, function(sh) {
      sh.getRange(2, 2).setNumberFormat('#,##0.00');
      sh.getRange(3, 2, 2, 1).setNumberFormat('0.00%');
      sh.getRange(5, 2, 2, 1).setNumberFormat('#,##0.00');
      sh.getRange(15, 2, 13, 1).setNumberFormat('#,##0.00');
      sh.getRange(15, 3).setNumberFormat('#,##0.00');
      sh.getRange(17, 3, 5, 1).setNumberFormat('0.00%');
      sh.getRange(22, 3).setNumberFormat('#,##0.00');
      sh.getRange(24, 3, 4, 1).setNumberFormat('#,##0.00');
    }, forceFormats, false);
  }

  // 4. Matrice Stagionalità (residuo dinamico oltre l'ultima colonna visualizzata)
  if (targets.stagionalita) {
    const shStag = getSheetFlex_('STAGIONALITA', true);
    const maxStagYear = Math.max(2027, tYear);
    const yrs = [];
    for (let y = 2018; y <= maxStagYear; y++) yrs.push(y);
    const numStagCols = yrs.length + 3;
    const stagRows = [];
    stagRows.push(['Mese (Competenza Pro-Rata)'].concat(yrs.map(String)).concat(['Totale Riga', '']));
    for (let m = 0; m < 12; m++) {
      let rSum = 0;
      const row = [MESI_IT[m]];
      for (let yi = 0; yi < yrs.length; yi++) {
        const v = round2_((csv.compByYearMonth[String(yrs[yi])] || [])[m] || 0);
        row.push(v); rSum += v;
      }
      row.push(round2_(rSum), '');
      stagRows.push(row);
    }
    const compTotRow = ['Totale Anno (Competenza)'];
    let compGrand = 0;
    for (let yi = 0; yi < yrs.length; yi++) {
      const arr = csv.compByYearMonth[String(yrs[yi])] || [];
      let v = 0;
      for (let m = 0; m < arr.length; m++) v += arr[m];
      v = round2_(v);
      compTotRow.push(v); compGrand += v;
    }
    compTotRow.push(round2_(compGrand), '');
    stagRows.push(compTotRow);

    let compBeyondDisplayed = 0;
    Object.keys(csv.compByYearMonth).forEach(function(yk) {
      if (Number(yk) > maxStagYear) {
        const arr = csv.compByYearMonth[yk] || [];
        for (let m = 0; m < arr.length; m++) compBeyondDisplayed += arr[m] || 0;
      }
    });
    compBeyondDisplayed = round2_(compBeyondDisplayed);

    const reconRow = [
      'Residuo Competenza ' + (maxStagYear + 1) + '+', compBeyondDisplayed,
      'Totale Riconciliato', csv.totalComp,
      'Diff vs DAL', round2_(csv.totalDal - csv.totalComp)
    ];
    while (reconRow.length < numStagCols) reconRow.push('');
    stagRows.push(reconRow);

    stagRows.push(['Mese (DAL / Cassa Abb.)'].concat(yrs.map(String)).concat(['Totale Riga', 'Quota Media % (2022-2025)']));
    for (let m = 0; m < 12; m++) {
      let rSum = 0;
      const row = [MESI_IT[m]];
      for (let yi = 0; yi < yrs.length; yi++) {
        const v = round2_((csv.dalByYearMonth[String(yrs[yi])] || [])[m] || 0);
        row.push(v); rSum += v;
      }
      row.push(round2_(rSum), model.seasonalityWeights[m]);
      stagRows.push(row);
    }
    const dalTotRow = ['Totale Anno (DAL)'];
    let dalGrand = 0;
    for (let yi = 0; yi < yrs.length; yi++) {
      const arr = csv.dalByYearMonth[String(yrs[yi])] || [];
      let v = 0;
      for (let m = 0; m < arr.length; m++) v += arr[m];
      v = round2_(v);
      dalTotRow.push(v); dalGrand += v;
    }
    let wSum = 0;
    for (let m = 0; m < 12; m++) wSum += model.seasonalityWeights[m];
    dalTotRow.push(round2_(dalGrand), round4_(wSum));
    stagRows.push(dalTotRow);

    const prevCols = shStag.getLastColumn();
    writeMatrixSmart_(shStag, stagRows, numStagCols, function(sh) {
      sh.getRange(2, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00');
      sh.getRange(15, 2).setNumberFormat('#,##0.00');
      sh.getRange(15, 4).setNumberFormat('#,##0.00');
      sh.getRange(15, 6).setNumberFormat('#,##0.00');
      sh.getRange(17, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00');
      sh.getRange(17, numStagCols, 13, 1).setNumberFormat('0.00%');
    }, forceFormats || prevCols !== numStagCols, true);
    if (prevCols > numStagCols) {
      shStag.getRange(1, numStagCols + 1, Math.max(shStag.getLastRow(), stagRows.length), prevCols - numStagCols).clearContent();
    }
  }

  // 5. Ricavi Storici CSV
  if (targets.ricaviStorici) {
    const shRic = getSheetFlex_('RICAVI_STORICI', true);
    const maxRicYear = Math.max(2027, tYear);
    const yrs = [];
    for (let y = 2018; y <= maxRicYear; y++) yrs.push(y);
    const catYrs = [baseYear - 4, baseYear - 3, baseYear - 2, baseYear - 1, baseYear];

    const ricRows = [];
    ricRows.push(['Abbonamento (Top ' + baseYear + ')', 'N_Contratti', 'Ricavi_EUR', 'Media_EUR', 'Quota % su Totale ' + baseYear, '', '', '']);
    const totBase = (csv.byYearStats[baseYear] || {}).dal || 0;
    (csv.topAbbYear[String(baseYear)] || []).slice(0, 12).forEach(function(a) {
      ricRows.push([a.nome, a.count, a.sum, a.avg, totBase ? round4_(a.sum / totBase) : 0, '', '', '']);
    });
    ricRows.push(['Anno', 'N_Abb', 'Righe_Zero', 'Clienti_Unici', 'Ricavi_DAL', 'Ricavi_Competenza', 'Ticket_Medio', 'Ticket_Medio_Positivo']);
    yrs.forEach(function(y) {
      const st = csv.byYearStats[y] || { nAbb: 0, zeroRows: 0, clientiUnici: 0, dal: 0, comp: 0, ticketMedio: 0, ticketMedioPos: 0 };
      ricRows.push([y, st.nAbb, st.zeroRows, st.clientiUnici, st.dal, st.comp, st.ticketMedio, st.ticketMedioPos]);
    });
    ricRows.push(['Categoria', String(catYrs[0]), String(catYrs[1]), String(catYrs[2]), String(catYrs[3]), String(catYrs[4]), 'Quota % ' + baseYear, 'Var % ' + prevYear + '-' + baseYear]);
    CATEGORIE_ABB_ORDER.forEach(function(cat) {
      const m = csv.byCategoryYear[cat] || {};
      const vPrev = round2_(m[prevYear] || 0);
      const vBase = round2_(m[baseYear] || 0);
      ricRows.push([
        cat,
        round2_(m[catYrs[0]] || 0), round2_(m[catYrs[1]] || 0), round2_(m[catYrs[2]] || 0),
        vPrev, vBase,
        totBase ? round4_(vBase / totBase) : 0,
        vPrev ? round4_(vBase / vPrev - 1) : 0
      ]);
    });
    ricRows.push(['Scadenza Contratti Attivi', 'N_Contratti', 'Valore_EUR', 'Quota % Valore', '', '', '', '']);
    const actTot = csv.audit.activeValue || 0;
    const eb = csv.audit.expiryBuckets;
    const expRows = [
      ['Scaduti (data AL passata)', eb.expired || { count: 0, val: 0 }],
      ['<=30 gg', eb.le30],
      ['31-60 gg', eb.b31_60],
      ['61-90 gg', eb.b61_90],
      ['>90 gg', eb.gt90],
      ['Senza data fine', eb.noEndDate || { count: 0, val: 0 }]
    ];
    expRows.forEach(function(b) {
      ricRows.push([b[0], b[1].count, b[1].val, actTot ? round4_(b[1].val / actTot) : 0, '', '', '', '']);
    });

    writeMatrixSmart_(shRic, ricRows, 8, function(sh) {
      const topCount = Math.min(12, (csv.topAbbYear[String(baseYear)] || []).length);
      if (topCount > 0) {
        sh.getRange(2, 3, topCount, 2).setNumberFormat('#,##0.00');
        sh.getRange(2, 5, topCount, 1).setNumberFormat('0.00%');
      }
      const yrStart = 2 + topCount + 1;
      sh.getRange(yrStart, 5, yrs.length, 4).setNumberFormat('#,##0.00');
      const catStart = yrStart + yrs.length + 1;
      sh.getRange(catStart, 2, CATEGORIE_ABB_ORDER.length, 5).setNumberFormat('#,##0.00');
      sh.getRange(catStart, 7, CATEGORIE_ABB_ORDER.length, 2).setNumberFormat('0.00%');
      const expStart = catStart + CATEGORIE_ABB_ORDER.length + 1;
      sh.getRange(expStart, 3, expRows.length, 1).setNumberFormat('#,##0.00');
      sh.getRange(expStart, 4, expRows.length, 1).setNumberFormat('0.00%');
    }, forceFormats, true);
  }
}

const DASH_CONFIG = {
  TIMEZONE: 'Europe/Rome',
  CACHE_KEY_PREFIX: 'gym_dash_v2_',
  CSV_CACHE_BASE: 'gym_csv_v2',
  CSV_CACHE_TTL_SEC: 21600, // 6 ore (invalidata su modifica Import CSV o sync manuale)
  CACHE_CHUNK_CHARS: 40000, // margine sicuro sotto 100 KB UTF-8 per singola chiave CacheService
  MAX_FUTURE_AUDIT_ITEMS: 20,
  MAX_BEYOND_2027_ITEMS: 50,
  DEFAULT_TAX_RATE: 0.24,
  DEFAULT_GROWTH_RATE: 0.10,
  DEFAULT_MIN_CASH_ALERT: 5000,
  DEFAULT_STARTING_CASH: 0,
  SEASONALITY_YEARS: [2022, 2023, 2024, 2025],
  RECURRING_START_YEAR: 2026, // Confermato: costi ricorrenti applicati solo dal 2026 in poi
  FLOW_START_YEAR: 2025,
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

const DAYS_IN_MONTH_NON_LEAP = [0, 31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/* Cache in-memory valida per la singola esecuzione GAS */
let _SS_CACHE = null;
let _SHEETS_MAP_CACHE = null;
let _NORM_CACHE = {};
let _NORM_CACHE_SIZE = 0;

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
    .addItem('Svuota cache dashboard (incluso CSV)', 'clearAllCaches')
    .addSeparator()
    .addItem('Apri link Web App (istruzioni)', 'showWebAppHelp_')
    .addToUi();
}

/**
 * Invalida la cache quando l'utente modifica manualmente i fogli database.
 * La cache pesante di Import CSV viene svuotata SOLO se viene toccato Import CSV.
 */
function onEdit(e) {
  try {
    if (!e || !e.range) return;
    const sheetName = normalizeKey_(e.range.getSheet().getName());
    if (sheetName === 'importcsv') {
      clearCsvCache_();
      clearDashboardCache();
      return;
    }
    const watched = {
      movimenticassa: true,
      costiricorrenti: true,
      progetti: true,
      dashboardkpi: true,
      budget2027: true
    };
    if (watched[sheetName]) {
      clearDashboardCache();
    }
  } catch (err) {
    // non bloccare l'editing manuale nel foglio
  }
}

function autorizzaERicalcola() {
  return syncAllSummarySheets(DASH_CONFIG.DEFAULT_TARGET_YEAR, true);
}

function showWebAppHelp_() {
  const url = ScriptApp.getService().getUrl();
  const msg = url
    ? 'URL Web App attiva:\n' + url
    : 'La Web App non è ancora stata distribuita.\nVai su Estensioni → Apps Script → Distribuisci → Nuova distribuzione → App web.';
  SpreadsheetApp.getUi().alert('Dashboard Palestra', msg, SpreadsheetApp.getUi().ButtonSet.OK);
}

/* ============================================================================
 * 2. UTILITÀ DI NORMALIZZAZIONE, CACHE, DATE PURI JS E ACCESSO AI FOGLI
 * ============================================================================ */

function normalizeKey_(str) {
  if (str === null || str === undefined || str === '') return '';
  const raw = typeof str === 'string' ? str : String(str);
  const cached = _NORM_CACHE[raw];
  if (cached !== undefined) return cached;
  const norm = raw
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
  if (_NORM_CACHE_SIZE < 4000) {
    _NORM_CACHE[raw] = norm;
    _NORM_CACHE_SIZE++;
  }
  return norm;
}

function getSpreadsheet_() {
  if (!_SS_CACHE) {
    _SS_CACHE = SpreadsheetApp.getActiveSpreadsheet();
  }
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

function clearDashboardCache() {
  try {
    const cache = CacheService.getScriptCache();
    const keys = [
      DASH_CONFIG.CACHE_KEY_PREFIX + 'payload_default',
      'gym_dash_v1_payload_default'
    ];
    for (let y = 2024; y <= 2030; y++) {
      keys.push(DASH_CONFIG.CACHE_KEY_PREFIX + 'payload_' + y);
      keys.push('gym_dash_v1_payload_' + y);
    }
    cache.removeAll(keys);
  } catch (e) {}
  return { ok: true };
}

function clearAllCaches() {
  clearCsvCache_();
  clearDashboardCache();
  return { ok: true };
}

function putChunkedCache_(cache, baseKey, obj, ttlSec) {
  const str = JSON.stringify(obj);
  const chunkSize = DASH_CONFIG.CACHE_CHUNK_CHARS;
  const n = Math.ceil(str.length / chunkSize);
  if (n > 80) return false; // salvaguardia limiti ScriptCache
  const entries = {};
  for (let i = 0; i < n; i++) {
    entries[baseKey + '_' + i] = str.slice(i * chunkSize, (i + 1) * chunkSize);
  }
  entries[baseKey + '_meta'] = String(n);
  cache.putAll(entries, ttlSec);
  return true;
}

function getChunkedCache_(cache, baseKey) {
  const meta = cache.get(baseKey + '_meta');
  if (!meta) return null;
  const n = parseInt(meta, 10);
  if (!n || n < 1) return null;
  const keys = [];
  for (let i = 0; i < n; i++) keys.push(baseKey + '_' + i);
  const parts = cache.getAll(keys);
  let out = '';
  for (let i = 0; i < n; i++) {
    const chunk = parts[keys[i]];
    if (chunk === undefined || chunk === null) return null;
    out += chunk;
  }
  return JSON.parse(out);
}

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round4_(n) {
  return Math.round((Number(n) || 0) * 10000) / 10000;
}

function isLeapYear_(y) {
  return (y % 4 === 0 && (y % 100 !== 0 || y % 400 === 0));
}

function daysInMonth_(y, m) {
  if (m === 2) return isLeapYear_(y) ? 29 : 28;
  return DAYS_IN_MONTH_NON_LEAP[m] || 30;
}

/**
 * Converte una data gregoriana (y, m 1..12, d 1..31) in intero giorni da 1970-01-01.
 * Algoritmo esatto di Howard Hinnant: O(1), zero allocazioni, immune a DST/timezone.
 */
function daysFromCivil_(y, m, d) {
  const yy = m <= 2 ? y - 1 : y;
  const era = Math.floor(yy / 400);
  const yoe = yy - era * 400;
  const mp = m > 2 ? m - 3 : m + 9;
  const doy = Math.floor((153 * mp + 2) / 5) + d - 1;
  const doe = yoe * 365 + Math.floor(yoe / 4) - Math.floor(yoe / 100) + doy;
  return era * 146097 + doe - 719468;
}

function formatIsoYMD_(y, m, d) {
  return y + '-' + (m < 10 ? '0' + m : m) + '-' + (d < 10 ? '0' + d : d);
}

/**
 * Formatta un oggetto Date come YYYY-MM-DD in JS puro (evita il bridge Java lento
 * di Utilities.formatDate()). Richiede fuso orario progetto = Europe/Rome.
 */
function formatIsoDate_(d) {
  if (!d) return '';
  return formatIsoYMD_(d.getFullYear(), d.getMonth() + 1, d.getDate());
}

/**
 * Compatibilità per chiamanti che richiedono un oggetto Date a mezzanotte locale.
 */
function parseDateSafe_(raw) {
  const p = parseDateParts_(raw);
  return p ? new Date(p.y, p.m - 1, p.d) : null;
}

function parseNumber_(raw) {
  if (typeof raw === 'number') return isNaN(raw) ? 0 : raw;
  const res = parseSmartNumber_(raw, false);
  return isNaN(res.val) ? 0 : res.val;
}



function isTruthyFlag_(raw) {
  if (raw === true || raw === 1) return true;
  if (raw === false || raw === 0 || raw === '' || raw === null || raw === undefined) return false;
  const s = normalizeKey_(raw);
  return s === 'si' || s === 'yes' || s === 'true' || s === '1' || s === 'attivo' || s === 'x';
}

function sumProjectsTotals_(projects) {
  const tot = {
    budgetEntrate: 0,
    budgetSpese: 0,
    saldoPrevisto: 0,
    entrateReali: 0,
    speseReali: 0,
    saldoReale: 0
  };
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    tot.budgetEntrate += p.budgetEntrate;
    tot.budgetSpese += p.budgetSpese;
    tot.saldoPrevisto += p.saldoPrevisto;
    tot.entrateReali += p.entrateReali;
    tot.speseReali += p.speseReali;
    tot.saldoReale += p.saldoReale;
  }
  tot.budgetEntrate = round2_(tot.budgetEntrate);
  tot.budgetSpese = round2_(tot.budgetSpese);
  tot.saldoPrevisto = round2_(tot.saldoPrevisto);
  tot.entrateReali = round2_(tot.entrateReali);
  tot.speseReali = round2_(tot.speseReali);
  tot.saldoReale = round2_(tot.saldoReale);
  return tot;
}

/* ============================================================================
 * 3. LETTURA E PARSING DEI FOGLI DATABASE (SINGOLA LETTURA + RIUSO IN MEMORIA)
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
  const lastRow = sh.getLastRow();
  if (lastRow < 1) return params;
  const vals = sh.getRange(1, 1, Math.min(lastRow, 20), 2).getValues();
  for (let i = 0; i < vals.length; i++) {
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

function computeRecurringMonthlySchedule_(importo, frequenza, meseInizio, attivo) {
  const months = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  if (!attivo || !importo) return months;
  const amt = round2_(Number(importo) || 0);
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
    for (let m = start; m <= 12; m++) months[m - 1] = amt;
  }
  return months;
}

function parseRecurringRows_(data) {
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
    let annuo = 0;
    for (let m = 0; m < 12; m++) annuo += schedule[m];
    annuo = round2_(annuo);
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

function readRecurringCosts_() {
  const sh = getSheetFlex_('RICORRENTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return [];
  const data = sh.getRange(3, 1, lastRow - 2, 24).getValues();
  return parseRecurringRows_(data);
}

function parseMovementRows_(data) {
  const list = [];
  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    if (!r[0] && !r[1] && !r[6] && !r[9]) continue;
    const dp = parseDateParts_(r[1]);
    const anno = dp ? dp.y : (parseInt(r[2], 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR);
    const mese = dp ? dp.m : (parseInt(r[3], 10) || 1);
    const tipoRaw = normalizeKey_(r[4]);
    const tipo = tipoRaw.indexOf('usc') !== -1 ? 'Uscita' : 'Entrata';

    list.push({
      rowIndex: i + 2,
      id: r[0] !== '' ? Number(r[0]) : (i + 1),
      data: dp ? dp.iso : String(r[1] || ''),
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
  list.sort(compareMovementsDesc_);
  return list;
}

function readCashMovements_() {
  const sh = getSheetFlex_('MOVIMENTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return [];
  const data = sh.getRange(2, 1, lastRow - 1, 14).getValues();
  return parseMovementRows_(data);
}

function groupMovementsByProject_(movements) {
  const movByProj = {};
  if (!movements) return movByProj;
  for (let i = 0; i < movements.length; i++) {
    const m = movements[i];
    if (!m.idProgetto) continue;
    let bucket = movByProj[m.idProgetto];
    if (!bucket) {
      bucket = { ent: 0, usc: 0, count: 0 };
      movByProj[m.idProgetto] = bucket;
    }
    if (m.tipo === 'Entrata') bucket.ent += m.importo;
    else bucket.usc += m.importo;
    bucket.count++;
  }
  return movByProj;
}

function parseProjectRows_(data, movements) {
  const list = [];
  const movByProj = groupMovementsByProject_(movements);

  for (let i = 0; i < data.length; i++) {
    const r = data[i];
    const idRaw = r[0];
    const nome = String(r[1] || '').trim();
    if (!idRaw && !nome) continue;
    const idStr = String(idRaw !== '' ? idRaw : (i + 1)).trim();
    const dInizio = parseDateParts_(r[4]);
    const dFine = parseDateParts_(r[5]);
    const budEnt = round2_(parseNumber_(r[7]));
    const budSpe = round2_(parseNumber_(r[8]));
    const saldoPrev = round2_(budEnt - budSpe);

    const real = movByProj[idStr];
    const entReali = real ? round2_(real.ent) : 0;
    const speReali = real ? round2_(real.usc) : 0;
    const saldoReale = round2_(entReali - speReali);
    const scostamento = round2_(saldoReale - saldoPrev);
    const esito = computeProjectOutcome_(saldoReale, saldoPrev);

    list.push({
      rowIndex: i + 3,
      id: idStr,
      nome: nome,
      responsabile: String(r[2] || '').trim(),
      stato: String(r[3] || 'In Corso').trim() || 'In Corso',
      dataInizio: dInizio ? dInizio.iso : '',
      dataFine: dFine ? dFine.iso : '',
      meseImputazione: Math.max(1, Math.min(12, parseInt(r[6], 10) || (dInizio ? dInizio.m : 1))),
      annoBudget: dInizio ? dInizio.y : DASH_CONFIG.DEFAULT_TARGET_YEAR,
      budgetEntrate: budEnt,
      budgetSpese: budSpe,
      saldoPrevisto: saldoPrev,
      entrateReali: entReali,
      speseReali: speReali,
      saldoReale: saldoReale,
      scostamento: scostamento,
      esito: esito,
      note: String(r[15] || '').trim(),
      movimentiCount: real ? real.count : 0
    });
  }
  return list;
}

function readProjects_(movements) {
  const sh = getSheetFlex_('PROGETTI', false);
  if (!sh) return [];
  const lastRow = sh.getLastRow();
  if (lastRow < 3) return [];
  const data = sh.getRange(3, 1, lastRow - 2, 16).getValues();
  return parseProjectRows_(data, movements);
}

/* ============================================================================
 * 4. MOTORE DI ANALISI IMPORT CSV (~10.000 RIGHE) + CACHE CHUNKATA
 * ============================================================================ */

function emptyCsvSummary_() {
  return {
    totalRows: 0,
    corruptedDurationCount: 0,
    corruptedSample: [],
    totalDal: 0,
    totalComp: 0,
    minYear: 2018,
    maxYear: 2027,
    years: [],
    dalByYearMonth: {},
    compByYearMonth: {},
    compBeyond2027: 0,
    byYearStats: {},
    byCategoryYear: {},
    topAbbYear: {},
    audit: {
      duplicateCount: 0,
      duplicateSum: 0,
      duplicateByYear: {},
      zeroCount: 0,
      zeroTopAbb: [],
      futureCount: 0,
      futureSum: 0,
      futureItems: [],
      beyond2027Count: 0,
      beyond2027Sum: 0,
      beyond2027Items: [],
      activeCount: 0,
      activeUniqueClients: 0,
      activeValue: 0,
      activeByCategory: [],
      expiryBuckets: {
        le30: { count: 0, val: 0 },
        b31_60: { count: 0, val: 0 },
        b61_90: { count: 0, val: 0 },
        gt90: { count: 0, val: 0 }
      },
      refDate: formatIsoDate_(new Date())
    },
    _sheetLastRow: 0
  };
}

/**
 * Restituisce il riepilogo CSV da cache chunkata (6h) verificando che
 * lastRow del foglio Import CSV non sia cambiato (protegge anche da
 * aggiunte/eliminazioni righe fuori da onEdit).
 */
function getCsvSummaryCached_(forceRefresh) {
  const sh = getSheetFlex_('IMPORT_CSV', false);
  if (!sh) return { summary: emptyCsvSummary_(), cacheHit: false };
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return { summary: emptyCsvSummary_(), cacheHit: false };

  const cache = CacheService.getScriptCache();
  if (!forceRefresh) {
    try {
      const hit = getChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE);
      if (hit && hit._sheetLastRow === lastRow) {
        return { summary: hit, cacheHit: true };
      }
    } catch (e) {}
  }

  const summary = analyzeImportCsv_(sh, lastRow);
  summary._sheetLastRow = lastRow;
  try {
    putChunkedCache_(cache, DASH_CONFIG.CSV_CACHE_BASE, summary, DASH_CONFIG.CSV_CACHE_TTL_SEC);
  } catch (e) {}
  return { summary: summary, cacheHit: false };
}

function analyzeImportCsv_(optSheet, optLastRow) {
  const sh = optSheet || getSheetFlex_('IMPORT_CSV', false);
  if (!sh) return emptyCsvSummary_();
  const lastRow = optLastRow !== undefined ? optLastRow : sh.getLastRow();
  if (lastRow < 2) return emptyCsvSummary_();

  const numCols = Math.min(sh.getLastColumn(), 18);
  if (numCols < 1) return emptyCsvSummary_();

  // UNICA lettura per header + tutte le righe dati
  const allData = sh.getRange(1, 1, lastRow, numCols).getValues();
  const headers = allData[0].map(normalizeKey_);
  const rowCount = allData.length - 1;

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

  const now = new Date();
  const refY = now.getFullYear();
  const refM = now.getMonth() + 1;
  const refD = now.getDate();
  const refDayNum = daysFromCivil_(refY, refM, refD);
  const refIso = formatIsoYMD_(refY, refM, refD);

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
  const catCache = {};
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
  let beyond2027Count = 0;
  let beyond2027Sum = 0;
  const beyond2027Items = [];
  let activeCount = 0;
  let activeValue = 0;
  let minY = 9999;
  let maxY = 0;

  function ensureArr_(obj, yr) {
    let arr = obj[yr];
    if (!arr) {
      arr = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
      obj[yr] = arr;
    }
    return arr;
  }

  for (let i = 1; i < allData.length; i++) {
    const r = allData[i];
    const nome = String(r[idx.nome] || '').trim();
    const cognome = String(r[idx.cognome] || '').trim();
    const emailRaw = r[idx.email];
    const email = emailRaw ? String(emailRaw).trim().toLowerCase() : '';
    const abb = String(r[idx.abb] || '').trim();
    const d0 = parseDateParts_(r[idx.dal]);
    const d1 = parseDateParts_(r[idx.al]);
    if (!d0 && !abb && !nome) continue;

    const stato = normalizeKey_(r[idx.stato]);
    const terminato = normalizeKey_(r[idx.terminato]);
    const rawVal = r[idx.valore];

    let val;
    if (typeof rawVal === 'number') {
      val = isNaN(rawVal) ? 0 : rawVal;
    } else {
      const valParsed = parseSmartNumber_(rawVal, false);
      val = valParsed.val;
      if (valParsed.isCorruptedDuration) {
        corruptedCount++;
        if (corruptedSample.length < 5) {
          corruptedSample.push({
            row: i + 1,
            abb: abb,
            raw: String(rawVal)
          });
        }
        if (rawVal instanceof Date) {
          const hrs = (rawVal.getDate() - 30) * 24 + rawVal.getHours();
          const mins = rawVal.getMinutes();
          val = Math.max(0, hrs + mins / 100);
        } else {
          val = 0;
        }
      }
      if (isNaN(val)) val = 0;
    }

    const d0Iso = d0 ? d0.iso : '';
    const d1Iso = d1 ? d1.iso : '';
    const yr = d0 ? d0.y : 0;
    const m0 = d0 ? (d0.m - 1) : 0;

    let cat = catCache[abb];
    if (cat === undefined) {
      cat = classifyAbbonamento_(abb);
      catCache[abb] = cat;
    }

    // Audit duplicati esatti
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

    if (d0 && d0.dayNum > refDayNum) {
      futureCount++;
      futureSum += val;
      if (futureItems.length < DASH_CONFIG.MAX_FUTURE_AUDIT_ITEMS) {
        futureItems.push({ cliente: nome + ' ' + cognome, abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
      }
    }

    if (d1 && d1.y > 2027) {
      beyond2027Count++;
      beyond2027Sum += val;
      if (beyond2027Items.length < DASH_CONFIG.MAX_BEYOND_2027_ITEMS) {
        beyond2027Items.push({ cliente: nome + ' ' + cognome, abb: abb, dal: d0Iso, al: d1Iso, valore: round2_(val) });
      }
    }

    // Contratti attivi non terminati
    if (stato === 'attivo' && terminato === 'nonterminato') {
      activeCount++;
      activeValue += val;
      const cKey = email || (nome.toLowerCase() + '|' + cognome.toLowerCase());
      activeClients[cKey] = true;
      let aCat = activeCat[cat];
      if (!aCat) {
        aCat = { cat: cat, count: 0, val: 0 };
        activeCat[cat] = aCat;
      }
      aCat.count++;
      aCat.val += val;

      if (d1) {
        const diffDays = d1.dayNum - refDayNum;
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

    let ys = yrStats[yr];
    if (!ys) {
      ys = { anno: yr, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
      yrStats[yr] = ys;
      clientSetsByYr[yr] = {};
    }
    ys.nAbb++;
    if (val === 0) ys.zeroRows++;
    else { ys.posCount++; ys.posSum += val; }
    ys.dal += val;
    const ck = email || (nome.toLowerCase() + '|' + cognome.toLowerCase());
    clientSetsByYr[yr][ck] = true;

    let cyMap = catYr[cat];
    if (!cyMap) { cyMap = {}; catYr[cat] = cyMap; }
    cyMap[yr] = (cyMap[yr] || 0) + val;

    let yrAbb = abbByYr[yr];
    if (!yrAbb) { yrAbb = {}; abbByYr[yr] = yrAbb; }
    let abbObj = yrAbb[abb];
    if (!abbObj) { abbObj = { nome: abb, count: 0, sum: 0 }; yrAbb[abb] = abbObj; }
    abbObj.count++;
    abbObj.sum += val;

    // Pro-rata competenza DAL–AL in aritmetica intera pura (zero Date objects!)
    if (val !== 0) {
      if (!d1 || d1.dayNum < d0.dayNum) {
        ensureArr_(compYM, yr)[m0] += val;
        totalComp += val;
        if (yr > 2027) compBeyond2027 += val;
      } else {
        const totalDays = d1.dayNum - d0.dayNum + 1;
        const daily = val / totalDays;
        let cy = d0.y;
        let cm = d0.m; // 1..12
        const ey = d1.y;
        const em = d1.m;
        while (cy < ey || (cy === ey && cm <= em)) {
          const segStartD = (cy === d0.y && cm === d0.m) ? d0.d : 1;
          const segEndD = (cy === ey && cm === em) ? d1.d : daysInMonth_(cy, cm);
          const portion = daily * (segEndD - segStartD + 1);
          ensureArr_(compYM, cy)[cm - 1] += portion;
          totalComp += portion;
          if (cy > 2027) compBeyond2027 += portion;
          if (cy > maxY) maxY = cy;
          cm++;
          if (cm > 12) { cm = 1; cy++; }
        }
      }
    }
  }

  // Finalizza annuali
  const years = [];
  if (minY <= maxY) {
    const capYear = Math.min(maxY, 2030);
    for (let y = minY; y <= capYear; y++) {
      years.push(y);
      if (!yrStats[y]) {
        yrStats[y] = { anno: y, nAbb: 0, zeroRows: 0, dal: 0, comp: 0, posCount: 0, posSum: 0 };
        clientSetsByYr[y] = {};
      }
      const cArr = compYM[y];
      let cSum = 0;
      if (cArr) {
        for (let m = 0; m < 12; m++) cSum += cArr[m];
      }
      yrStats[y].comp = round2_(cSum);
      yrStats[y].dal = round2_(yrStats[y].dal);
      yrStats[y].clientiUnici = Object.keys(clientSetsByYr[y]).length;
      yrStats[y].ticketMedio = yrStats[y].nAbb ? round2_(yrStats[y].dal / yrStats[y].nAbb) : 0;
      yrStats[y].ticketMedioPos = yrStats[y].posCount ? round2_(yrStats[y].posSum / yrStats[y].posCount) : 0;
    }
  }

  // Top abbonamenti per anno (primi 15)
  const topAbbYear = {};
  Object.keys(abbByYr).forEach(function(yk) {
    const map = abbByYr[yk];
    const arr = Object.keys(map).map(function(k) {
      const o = map[k];
      return { nome: o.nome, count: o.count, sum: round2_(o.sum), avg: o.count ? round2_(o.sum / o.count) : 0 };
    });
    arr.sort(function(a, b) { return b.sum - a.sum; });
    topAbbYear[yk] = arr.slice(0, 15);
  });

  // Top righe €0
  const zeroTopAbb = Object.keys(zeroAbbCount).map(function(k) {
    return { nome: k, count: zeroAbbCount[k] };
  }).sort(function(a, b) { return b.count - a.count; }).slice(0, 8);

  // Categorie attive
  const activeByCategory = Object.keys(activeCat).map(function(k) {
    return { cat: k, count: activeCat[k].count, val: round2_(activeCat[k].val) };
  }).sort(function(a, b) { return b.val - a.val; });

  // Arrotonda matrici mensili e categorie
  Object.keys(dalYM).forEach(function(k) { dalYM[k] = dalYM[k].map(round2_); });
  Object.keys(compYM).forEach(function(k) { compYM[k] = compYM[k].map(round2_); });
  Object.keys(catYr).forEach(function(cat) {
    const m = catYr[cat];
    Object.keys(m).forEach(function(y) { m[y] = round2_(m[y]); });
  });

  return {
    totalRows: rowCount,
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
      beyond2027Count: beyond2027Count,
      beyond2027Sum: round2_(beyond2027Sum),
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
    },
    _sheetLastRow: lastRow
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
 * 5. MODELLO FINANZIARIO (STAGIONALITÀ, FLUSSO CASSA & BUDGET ANNO SUCCESSIVO)
 * ============================================================================ */

function computeSeasonality_(csv) {
  const weights = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  let validYears = 0;
  DASH_CONFIG.SEASONALITY_YEARS.forEach(function(yr) {
    const arr = csv.dalByYearMonth[String(yr)];
    if (!arr) return;
    let sum = 0;
    for (let m = 0; m < 12; m++) sum += arr[m];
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

  // Costi ricorrenti attivi mensili (12 elementi)
  const recMonthly = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0];
  for (let i = 0; i < recurring.length; i++) {
    const c = recurring[i];
    if (!c.attivo) continue;
    for (let m = 0; m < 12; m++) recMonthly[m] += c.mesi[m];
  }
  const recMonthlyR = recMonthly.map(round2_);
  let recAnnualTotal = 0;
  for (let m = 0; m < 12; m++) recAnnualTotal += recMonthlyR[m];
  recAnnualTotal = round2_(recAnnualTotal);

  // Raggruppa movimenti manuali per anno-mese
  const movByYM = {};
  for (let i = 0; i < movements.length; i++) {
    const m = movements[i];
    const k = m.anno + '-' + m.mese;
    let b = movByYM[k];
    if (!b) {
      b = { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
      movByYM[k] = b;
    }
    if (m.tipo === 'Entrata') {
      b.ent += m.importo;
      if (!m.idProgetto) b.entNonProj += m.importo;
    } else {
      b.usc += m.importo;
      if (m.ricorrenteRef) b.uscRic += m.importo;
      else {
        b.uscNonRic += m.importo;
        if (!m.idProgetto) b.uscNonProj += m.importo;
      }
    }
  }

  // Budget progetti imputati per anno-mese
  const projBudByYM = {};
  for (let i = 0; i < projects.length; i++) {
    const p = projects[i];
    const k = (p.annoBudget || tYear) + '-' + (p.meseImputazione || 1);
    let pb = projBudByYM[k];
    if (!pb) { pb = { ent: 0, spe: 0 }; projBudByYM[k] = pb; }
    pb.ent += p.budgetEntrate;
    pb.spe += p.budgetSpese;
  }

  // Run-Rate stagionalizzato dell'anno base (Gen-Nov + quota Dic o consuntivo pieno se maggiore)
  const baseArr = csv.dalByYearMonth[String(baseYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  let baseJanNov = 0;
  for (let m = 0; m < 11; m++) baseJanNov += baseArr[m] || 0;
  const baseFullYear = baseJanNov + (baseArr[11] || 0);
  const decWeight = weights[11] > 0 && weights[11] < 0.9 ? weights[11] : (1 / 12);
  const runRateStag = round2_(Math.max(baseFullYear, baseJanNov / (1 - decWeight)));

  const budgetRicaviTotal = round2_(runRateStag * (1 + params.crescitaBudgetPct));
  const dalTargetArr = csv.dalByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];
  const compTargetArr = csv.compByYearMonth[String(tYear)] || [0,0,0,0,0,0,0,0,0,0,0,0];

  const flowRows = [];
  let cassaCum = params.cassaIniziale;
  let cassaFineBaseYear = params.cassaIniziale;

  for (let yr = DASH_CONFIG.FLOW_START_YEAR; yr <= tYear; yr++) {
    const isBudgetYear = (yr >= tYear);
    const applyRecurring = (yr >= DASH_CONFIG.RECURRING_START_YEAR); // Solo dal 2026 in poi
    const dalArr = csv.dalByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];
    const compArr = csv.compByYearMonth[String(yr)] || [0,0,0,0,0,0,0,0,0,0,0,0];

    for (let m = 1; m <= 12; m++) {
      const ymKey = yr + '-' + m;
      const mov = movByYM[ymKey] || { ent: 0, entNonProj: 0, usc: 0, uscNonRic: 0, uscNonProj: 0, uscRic: 0 };
      const pb = projBudByYM[ymKey] || { ent: 0, spe: 0 };

      const ricDal = round2_(dalArr[m - 1] || 0);
      const ricComp = round2_(compArr[m - 1] || 0);
      const altreEntManuali = round2_(mov.ent);

      // Costi ricorrenti applicati solo dal 2026 in poi; nei consuntivi evitiamo doppio conteggio con mov.uscRic
      const recEff = applyRecurring ? recMonthlyR[m - 1] : 0;
      const recGap = Math.max(0, round2_(recEff - mov.uscRic));

      const uscManuali = round2_(mov.usc);
      const uscProjBud = isBudgetYear ? round2_(pb.spe) : 0;

      // Flusso Cassa Consuntivo puro
      const entCassaCons = round2_(ricDal + altreEntManuali);
      const uscCassaCons = round2_(recGap + uscManuali);
      const margineCassaCons = round2_(entCassaCons - uscCassaCons);

      // Flusso Previsionale / Misto
      const budRicMese = isBudgetYear ? round2_(budgetRicaviTotal * weights[m - 1]) : ricDal;
      const entPrev = isBudgetYear ? round2_(budRicMese + pb.ent + mov.entNonProj) : entCassaCons;
      const uscPrev = isBudgetYear ? round2_(recEff + pb.spe + mov.uscNonProj) : uscCassaCons;
      const marginePrev = round2_(entPrev - uscPrev);

      // Competenza CE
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
  }

  // Tabella Budget Target Year dedicata
  const budgetRows = [];
  let cassaCumBud = cassaFineBaseYear;
  const applyRecTarget = (tYear >= DASH_CONFIG.RECURRING_START_YEAR);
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
    const recM = applyRecTarget ? recMonthlyR[m - 1] : 0;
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

function buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvCacheHit, omitCsv) {
  const payload = {
    meta: {
      spreadsheetName: getSpreadsheet_().getName(),
      generatedAt: Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm:ss'),
      targetYear: tYear,
      baseYear: tYear - 1,
      availableYears: csv.years.length ? csv.years : [2025, 2026, 2027],
      csvCacheHit: !!csvCacheHit,
      elapsedMs: Date.now() - startMs
    },
    params: params,
    recurring: recurring,
    movements: movements,
    projects: projects,
    projectsTotal: sumProjectsTotals_(projects),
    model: model
  };
  if (!omitCsv) {
    payload.csv = csv;
  }
  return payload;
}

/* ============================================================================
 * 6. API PUBBLICA DI LETTURA
 * ============================================================================ */

/**
 * Carica il payload completo per la Web App.
 * - forceRefresh: ignorato per la cache CSV (salvo forceCsvRefresh === true),
 *   così cambiare anno target o ricaricare la vista NON riparsa le 10.000 righe.
 * - forceCsvRefresh: forza la rianalisi integrale del foglio Import CSV.
 */
function getDashboardData(targetYear, forceRefresh, forceCsvRefresh) {
  const startMs = Date.now();
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

  const params = readConfigParams_();
  const csvRes = getCsvSummaryCached_(forceCsvRefresh === true);
  const csv = csvRes.summary;
  const recurring = readRecurringCosts_();
  const movements = readCashMovements_();
  const projects = readProjects_(movements);
  const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

  return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, false);
}

/* ============================================================================
 * 7. API DI SCRITTURA BIDIREZIONALE (SINCRONA + SELETTIVA)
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
    const startMs = Date.now();
    const pIn = params || {};
    const tYear = parseInt(pIn.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const current = readConfigParams_();
    const merged = {
      cassaIniziale: (pIn.cassaIniziale !== undefined && pIn.cassaIniziale !== null && pIn.cassaIniziale !== '')
        ? round2_(parseNumber_(pIn.cassaIniziale))
        : current.cassaIniziale,
      crescitaBudgetPct: (pIn.crescitaBudgetPct !== undefined && pIn.crescitaBudgetPct !== null && pIn.crescitaBudgetPct !== '')
        ? parsePercent_(pIn.crescitaBudgetPct, current.crescitaBudgetPct)
        : current.crescitaBudgetPct,
      aliquotaFiscalePct: (pIn.aliquotaFiscalePct !== undefined && pIn.aliquotaFiscalePct !== null && pIn.aliquotaFiscalePct !== '')
        ? parsePercent_(pIn.aliquotaFiscalePct, current.aliquotaFiscalePct)
        : current.aliquotaFiscalePct,
      sogliaCassaMinima: (pIn.sogliaCassaMinima !== undefined && pIn.sogliaCassaMinima !== null && pIn.sogliaCassaMinima !== '')
        ? round2_(parseNumber_(pIn.sogliaCassaMinima))
        : current.sogliaCassaMinima
    };

    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, merged, recurring, movements, projects, tYear);

    // Scrittura sincrona dei soli 3 fogli che dipendono dai parametri (Dashboard KPI scritta UNA sola volta!)
    writeSummarySheets_(csv, merged, projects, model, tYear, {
      flusso: true,
      budget: true,
      kpi: true,
      stagionalita: false,
      ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, merged, recurring, movements, projects, model, startMs, csvRes.cacheHit, pIn.omitCsv === true);
  });
}

function saveRecurringCost(item) {
  return withLock_(function() {
    const startMs = Date.now();
    const inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const sh = getSheetFlex_('RICORRENTI', true);
    let lastRow = ensureRecurringHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 3 ? sh.getRange(3, 1, lastRow - 2, 24).getValues() : [];

    let id = inp.id ? parseInt(inp.id, 10) : 0;
    let targetRow = 0;
    let targetIdx = -1;
    let maxId = 0;
    let firstEmptyIdx = -1;

    // Singola scansione in memoria per ID esistente, maxId e prima riga vuota
    for (let i = 0; i < rawRows.length; i++) {
      const rId = Number(rawRows[i][0]) || 0;
      if (rId > maxId) maxId = rId;
      if (id && rId === id) {
        targetRow = i + 3;
        targetIdx = i;
      }
      if (firstEmptyIdx === -1 && !rawRows[i][0] && !String(rawRows[i][1] || '').trim()) {
        firstEmptyIdx = i;
      }
    }

    if (!targetRow) {
      id = id || (maxId + 1);
      if (firstEmptyIdx !== -1) {
        targetIdx = firstEmptyIdx;
        targetRow = firstEmptyIdx + 3;
      } else {
        targetIdx = rawRows.length;
        targetRow = Math.max(3, lastRow + 1);
      }
    }

    const importo = round2_(parseNumber_(inp.importo));
    const freq = String(inp.frequenza || 'Mensile').trim();
    const meseInizio = Math.max(1, Math.min(12, parseInt(inp.meseInizio, 10) || 1));
    const giorno = Math.max(1, Math.min(31, parseInt(inp.giornoAddebito, 10) || 1));
    const attivo = inp.attivo === true || isTruthyFlag_(inp.attivo);
    const schedule = computeRecurringMonthlySchedule_(importo, freq, meseInizio, attivo);
    let annuo = 0;
    for (let m = 0; m < 12; m++) annuo += schedule[m];
    annuo = round2_(annuo);
    const equivMensile = round2_(annuo / 12);

    const rowData = [
      id,
      String(inp.voce || '').trim(),
      String(inp.categoria || 'Altro').trim(),
      String(inp.fornitore || '').trim(),
      importo,
      freq,
      meseInizio,
      giorno,
      attivo ? 'Sì' : 'No',
      equivMensile,
      annuo,
      String(inp.note || '').trim()
    ].concat(schedule);

    sh.getRange(targetRow, 1, 1, 24).setValues([rowData]);
    if (targetRow > lastRow) {
      sh.getRange(targetRow, 5).setNumberFormat('#,##0.00');
      sh.getRange(targetRow, 10, 1, 2).setNumberFormat('#,##0.00');
      sh.getRange(targetRow, 13, 1, 12).setNumberFormat('#,##0.00');
    }

    rawRows[targetIdx] = rowData;
    const recurring = parseRecurringRows_(rawRows);
    writeRecurringTotalsRowOnly_(sh, recurring, false);

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true,
      budget: true,
      kpi: true,
      stagionalita: false,
      ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, inp.omitCsv === true);
  });
}

function deleteRecurringCost(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const numId = Number(id);

    const sh = getSheetFlex_('RICORRENTI', false);
    let rawRows = [];
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 3) {
        rawRows = sh.getRange(3, 1, lastRow - 2, 24).getValues();
        for (let i = 0; i < rawRows.length; i++) {
          if (Number(rawRows[i][0]) === numId) {
            sh.deleteRow(i + 3);
            rawRows.splice(i, 1);
            deleted = true;
            break;
          }
        }
      }
    }

    const recurring = parseRecurringRows_(rawRows);
    if (sh && deleted) {
      writeRecurringTotalsRowOnly_(sh, recurring, false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true,
        budget: true,
        kpi: true,
        stagionalita: false,
        ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

function saveProject(item) {
  return withLock_(function() {
    const startMs = Date.now();
    const inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const sh = getSheetFlex_('PROGETTI', true);
    const lastRow = ensureProjectHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 3 ? sh.getRange(3, 1, lastRow - 2, 16).getValues() : [];

    let id = inp.id ? String(inp.id).trim() : '';
    let targetRow = 0;
    let targetIdx = -1;
    let maxId = 0;
    let firstEmptyIdx = -1;

    for (let i = 0; i < rawRows.length; i++) {
      const sid = String(rawRows[i][0] || '').trim();
      const rid = parseInt(sid, 10) || 0;
      if (rid > maxId) maxId = rid;
      if (id && sid === id) {
        targetRow = i + 3;
        targetIdx = i;
      }
      if (firstEmptyIdx === -1 && !sid && !String(rawRows[i][1] || '').trim()) {
        firstEmptyIdx = i;
      }
    }

    if (!targetRow) {
      id = id || String(maxId + 1);
      if (firstEmptyIdx !== -1) {
        targetIdx = firstEmptyIdx;
        targetRow = firstEmptyIdx + 3;
      } else {
        targetIdx = rawRows.length;
        targetRow = Math.max(3, lastRow + 1);
      }
    }

    const movements = readCashMovements_();
    let entReali = 0;
    let speReali = 0;
    for (let i = 0; i < movements.length; i++) {
      if (movements[i].idProgetto === id) {
        if (movements[i].tipo === 'Entrata') entReali += movements[i].importo;
        else speReali += movements[i].importo;
      }
    }

    const dInizio = parseDateParts_(inp.dataInizio);
    const dFine = parseDateParts_(inp.dataFine);
    const budEnt = round2_(parseNumber_(inp.budgetEntrate));
    const budSpe = round2_(parseNumber_(inp.budgetSpese));
    const saldoPrev = round2_(budEnt - budSpe);
    const meseImp = Math.max(1, Math.min(12, parseInt(inp.meseImputazione, 10) || (dInizio ? dInizio.m : 1)));

    entReali = round2_(entReali);
    speReali = round2_(speReali);
    const saldoReale = round2_(entReali - speReali);
    const scost = round2_(saldoReale - saldoPrev);
    const esito = computeProjectOutcome_(saldoReale, saldoPrev);

    const rowData = [
      id,
      String(inp.nome || '').trim(),
      String(inp.responsabile || '').trim(),
      String(inp.stato || 'In Corso').trim(),
      dInizio ? dInizio.iso : '',
      dFine ? dFine.iso : '',
      meseImp,
      budEnt,
      budSpe,
      saldoPrev,
      entReali,
      speReali,
      saldoReale,
      scost,
      esito,
      String(inp.note || '').trim()
    ];

    sh.getRange(targetRow, 1, 1, 16).setValues([rowData]);
    if (targetRow > lastRow) {
      sh.getRange(targetRow, 8, 1, 7).setNumberFormat('#,##0.00');
    }

    rawRows[targetIdx] = rowData;
    const projects = parseProjectRows_(rawRows, movements);
    writeProjectTotalsRowOnly_(sh, projects, false);

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true,
      budget: true,
      kpi: true,
      stagionalita: false,
      ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, inp.omitCsv === true);
  });
}

function deleteProject(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const idStr = String(id).trim();

    const sh = getSheetFlex_('PROGETTI', false);
    let rawRows = [];
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 3) {
        rawRows = sh.getRange(3, 1, lastRow - 2, 16).getValues();
        for (let i = 0; i < rawRows.length; i++) {
          if (String(rawRows[i][0]).trim() === idStr) {
            sh.deleteRow(i + 3);
            rawRows.splice(i, 1);
            deleted = true;
            break;
          }
        }
      }
    }

    const movements = readCashMovements_();
    const projects = parseProjectRows_(rawRows, movements);
    if (sh && deleted) {
      // Eliminare un progetto non cambia i rollup J:O degli altri: aggiorniamo solo la riga 2 totali!
      writeProjectTotalsRowOnly_(sh, projects, false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true,
        budget: true,
        kpi: true,
        stagionalita: false,
        ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

function saveCashMovement(item) {
  return withLock_(function() {
    const startMs = Date.now();
    const inp = item || {};
    const tYear = parseInt(inp.targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureMovementHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];

    let id = inp.id ? parseInt(inp.id, 10) : 0;
    let targetRow = 0;
    let targetIdx = -1;
    let maxId = 0;
    let oldProjId = '';

    // UNICA scansione di Movimenti Cassa per ID esistente, vecchio progetto e maxId
    for (let i = 0; i < rawRows.length; i++) {
      const rid = Number(rawRows[i][0]) || 0;
      if (rid > maxId) maxId = rid;
      if (id && rid === id) {
        targetRow = i + 2;
        targetIdx = i;
        oldProjId = rawRows[i][8] !== '' && rawRows[i][8] !== null ? String(rawRows[i][8]).trim() : '';
      }
    }

    if (!targetRow) {
      id = id || (maxId + 1);
      targetIdx = rawRows.length;
      targetRow = Math.max(2, lastRow + 1);
    }

    const dp = parseDateParts_(inp.data) || parseDateParts_(new Date());
    const tipo = normalizeKey_(inp.tipo).indexOf('usc') !== -1 ? 'Uscita' : 'Entrata';
    const importo = round2_(Math.abs(parseNumber_(inp.importo)));
    const newProjId = inp.idProgetto !== undefined && inp.idProgetto !== null ? String(inp.idProgetto).trim() : '';

    const rowData = [
      id,
      dp.iso,
      dp.y,
      dp.m,
      tipo,
      String(inp.categoria || 'Altro').trim(),
      String(inp.descrizione || '').trim(),
      String(inp.controparte || '').trim(),
      newProjId,
      importo,
      String(inp.metodoPagamento || '').trim(),
      String(inp.statoPagamento || 'Pagato').trim(),
      inp.ricorrenteRef !== undefined && inp.ricorrenteRef !== null ? String(inp.ricorrenteRef).trim() : '',
      String(inp.note || '').trim()
    ];

    sh.getRange(targetRow, 1, 1, 14).setValues([rowData]);
    if (targetRow > lastRow) {
      sh.getRange(targetRow, 2).setNumberFormat('yyyy-mm-dd');
      sh.getRange(targetRow, 10).setNumberFormat('#,##0.00');
    }

    rawRows[targetIdx] = rowData;
    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);

    // Aggiorna Progetti SOLO se il movimento era o è collegato a un progetto (solo righe interessate + totali)
    const affectedProjIds = [];
    if (oldProjId) affectedProjIds.push(oldProjId);
    if (newProjId && newProjId !== oldProjId) affectedProjIds.push(newProjId);
    if (affectedProjIds.length > 0) {
      const shProj = getSheetFlex_('PROGETTI', false);
      if (shProj) refreshProjectRollupsSelective_(shProj, projects, affectedProjIds, false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true,
      budget: true,
      kpi: true,
      stagionalita: false,
      ricaviStorici: false
    }, false);

    clearDashboardCache();
    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, inp.omitCsv === true);
  });
}

function deleteCashMovement(id, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const numId = Number(id);

    const sh = getSheetFlex_('MOVIMENTI', false);
    let rawRows = [];
    let oldProjId = '';
    let deleted = false;
    if (sh) {
      const lastRow = sh.getLastRow();
      if (lastRow >= 2) {
        rawRows = sh.getRange(2, 1, lastRow - 1, 14).getValues();
        for (let i = 0; i < rawRows.length; i++) {
          if (Number(rawRows[i][0]) === numId) {
            oldProjId = rawRows[i][8] !== '' && rawRows[i][8] !== null ? String(rawRows[i][8]).trim() : '';
            sh.deleteRow(i + 2);
            rawRows.splice(i, 1);
            deleted = true;
            break;
          }
        }
      }
    }

    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);

    if (deleted && oldProjId) {
      const shProj = getSheetFlex_('PROGETTI', false);
      if (shProj) refreshProjectRollupsSelective_(shProj, projects, [oldProjId], false);
    }

    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const recurring = readRecurringCosts_();
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (deleted) {
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true,
        budget: true,
        kpi: true,
        stagionalita: false,
        ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true);
  });
}

/**
 * Materializza i costi ricorrenti attivi previsti in (anno, mese) dentro
 * Movimenti Cassa, saltando quelli già registrati (match su Ricorrente_Ref + Anno + Mese).
 */
function generaMovimentiDaRicorrenti(anno, mese, statoPagamento, targetYear, omitCsv) {
  return withLock_(function() {
    const startMs = Date.now();
    const yr = parseInt(anno, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
    const ms = Math.max(1, Math.min(12, parseInt(mese, 10) || 1));
    const tYear = parseInt(targetYear, 10) || yr;
    const stato = statoPagamento || 'Previsto';

    const recurring = readRecurringCosts_();
    const sh = getSheetFlex_('MOVIMENTI', true);
    const lastRow = ensureMovementHeaders_(sh, sh.getLastRow());
    const rawRows = lastRow >= 2 ? sh.getRange(2, 1, lastRow - 1, 14).getValues() : [];

    const existingKeys = {};
    let maxId = 0;
    for (let i = 0; i < rawRows.length; i++) {
      const r = rawRows[i];
      const rid = Number(r[0]) || 0;
      if (rid > maxId) maxId = rid;
      const ricRef = r[12] !== '' && r[12] !== null ? String(r[12]).trim() : '';
      if (ricRef) {
        const dp = parseDateParts_(r[1]);
        const my = dp ? dp.y : (parseInt(r[2], 10) || 0);
        const mm = dp ? dp.m : (parseInt(r[3], 10) || 0);
        existingKeys[ricRef + '|' + my + '|' + mm] = true;
      }
    }

    const maxDay = daysInMonth_(yr, ms);
    const newRows = [];
    for (let i = 0; i < recurring.length; i++) {
      const c = recurring[i];
      if (!c.attivo) continue;
      const amt = c.mesi[ms - 1] || 0;
      if (amt <= 0) continue;
      const key = String(c.id) + '|' + yr + '|' + ms;
      if (existingKeys[key]) continue;
      maxId++;
      const day = Math.min(c.giornoAddebito || 1, maxDay);
      const dtStr = formatIsoYMD_(yr, ms, day);
      const newRow = [
        maxId, dtStr, yr, ms, 'Uscita', c.categoria || 'Costi Ricorrenti',
        c.voce, c.fornitore || '', '', round2_(amt), '', stato, String(c.id),
        'Generato da costo ricorrente (' + c.frequenza + ')'
      ];
      newRows.push(newRow);
      rawRows.push(newRow);
    }

    if (newRows.length > 0) {
      const startRow = Math.max(2, lastRow + 1);
      sh.getRange(startRow, 1, newRows.length, 14).setValues(newRows);
      sh.getRange(startRow, 2, newRows.length, 1).setNumberFormat('yyyy-mm-dd');
      sh.getRange(startRow, 10, newRows.length, 1).setNumberFormat('#,##0.00');
    }

    const movements = parseMovementRows_(rawRows);
    const projects = readProjects_(movements);
    const params = readConfigParams_();
    const csvRes = getCsvSummaryCached_(false);
    const csv = csvRes.summary;
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    if (newRows.length > 0) {
      // Nessun progetto viene toccato dai ricorrenti automatici
      writeSummarySheets_(csv, params, projects, model, tYear, {
        flusso: true,
        budget: true,
        kpi: true,
        stagionalita: false,
        ricaviStorici: false
      }, false);
      clearDashboardCache();
    }

    return {
      createdCount: newRows.length,
      data: buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, omitCsv === true)
    };
  });
}

/* ============================================================================
 * 8. IMPORTAZIONE SICURA CSV DAL GESTIONALE (ANTI-CORRUZIONE DURATE)
 * ============================================================================ */

function importCsvRows(csvText, mode, targetYear) {
  return withLock_(function() {
    const startMs = Date.now();
    const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;

    if (!csvText || !String(csvText).trim()) {
      throw new Error('File CSV vuoto o non valido.');
    }
    const cleanText = String(csvText).replace(/^\uFEFF/, '');
    const firstLine = cleanText.split(/\r?\n/, 1)[0] || '';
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
      if (!r || r.length < 3) continue;
      let hasText = false;
      for (let c = 0; c < Math.min(18, r.length); c++) {
        if (r[c] !== undefined && r[c] !== null && String(r[c]).trim() !== '') { hasText = true; break; }
      }
      if (!hasText) continue;

      const row = new Array(18).fill('');
      for (let c = 0; c < Math.min(18, r.length); c++) {
        row[c] = String(r[c] === undefined || r[c] === null ? '' : r[c]).trim();
      }
      const d0 = parseDateParts_(row[idxDal]);
      const d1 = parseDateParts_(row[idxAl]);
      row[idxDal] = d0 ? d0.iso : row[idxDal];
      row[idxAl] = d1 ? d1.iso : row[idxAl];
      row[idxVal] = round2_(parseNumber_(row[idxVal]));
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
    let newLastRow = sh.getLastRow();

    if (mode === 'append' && newLastRow >= 2) {
      const existing = sh.getRange(2, 1, newLastRow - 1, 18).getValues();
      const seen = {};
      for (let i = 0; i < existing.length; i++) {
        const er = existing[i];
        const ed0 = parseDateParts_(er[idxDal]);
        const ed1 = parseDateParts_(er[idxAl]);
        const ev = round2_(parseNumber_(er[idxVal]));
        const key = er[idxNome] + '|' + er[idxCog] + '|' + String(er[idxEmail] || '').toLowerCase() + '|' +
          er[idxAbb] + '|' + (ed0 ? ed0.iso : er[idxDal]) + '|' + (ed1 ? ed1.iso : er[idxAl]) + '|' + ev;
        seen[key] = true;
      }
      const toAppend = [];
      for (let i = 0; i < outRows.length; i++) {
        const nr = outRows[i];
        const key = nr[idxNome] + '|' + nr[idxCog] + '|' + String(nr[idxEmail] || '').toLowerCase() + '|' +
          nr[idxAbb] + '|' + nr[idxDal] + '|' + nr[idxAl] + '|' + nr[idxVal];
        if (seen[key]) { skippedCount++; continue; }
        seen[key] = true;
        toAppend.push(nr);
      }
      if (toAppend.length > 0) {
        const startRow = newLastRow + 1;
        // Forza formato testo per date ISO e numero puro per VALORE (anti-bug durate PT..H)
        sh.getRange(startRow, 10, toAppend.length, 2).setNumberFormat('@');
        sh.getRange(startRow, 18, toAppend.length, 1).setNumberFormat('0.00');
        sh.getRange(startRow, 1, toAppend.length, 18).setValues(toAppend);
        sh.getRange(startRow, 18, toAppend.length, 1).setNumberFormat('0.00');
        newLastRow += toAppend.length;
      }
      importedCount = toAppend.length;
    } else {
      sh.clearContents();
      sh.getRange(1, 1, 1, 18).setValues([stdHeaders]);
      if (outRows.length > 0) {
        sh.getRange(2, 10, outRows.length, 2).setNumberFormat('@');
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
        sh.getRange(2, 1, outRows.length, 18).setValues(outRows);
        sh.getRange(2, 18, outRows.length, 1).setNumberFormat('0.00');
      }
      importedCount = outRows.length;
      newLastRow = outRows.length + 1;
    }

    // UNICA rianalisi CSV post-import + aggiornamento cache chunkata
    clearCsvCache_();
    const csv = analyzeImportCsv_(sh, newLastRow);
    csv._sheetLastRow = newLastRow;
    try {
      putChunkedCache_(CacheService.getScriptCache(), DASH_CONFIG.CSV_CACHE_BASE, csv, DASH_CONFIG.CSV_CACHE_TTL_SEC);
    } catch (e) {}

    const params = readConfigParams_();
    const recurring = readRecurringCosts_();
    const movements = readCashMovements_();
    const projects = readProjects_(movements);
    const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

    // Scrittura sincrona dei 5 fogli dipendenti da Import CSV (forza formati solo su import CSV)
    writeSummarySheets_(csv, params, projects, model, tYear, {
      flusso: true,
      budget: true,
      kpi: true,
      stagionalita: true,
      ricaviStorici: true
    }, true);

    clearDashboardCache();
    return {
      importedCount: importedCount,
      skippedCount: skippedCount,
      mode: mode || 'replace',
      data: buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, false, false)
    };
  });
}

/* ============================================================================
 * 9. SINCRONIZZAZIONE E SCRITTURA SELETTIVA DEI FOGLI RIEPILOGO
 * ============================================================================ */

function ensureRecurringHeaders_(sh, knownLastRow) {
  const lastRow = knownLastRow !== undefined ? knownLastRow : sh.getLastRow();
  if (lastRow >= 3) return lastRow;
  if (lastRow >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return lastRow;
  const headers = [
    'ID_Costo','Voce_Costo','Categoria','Fornitore','Importo_Singola_Scadenza',
    'Frequenza','Mese_Inizio','Giorno_Addebito','Attivo','Equivalente_Mensile',
    'Impatto_Annuo_Stimato','Note','1','2','3','4','5','6','7','8','9','10','11','12'
  ];
  sh.getRange(1, 1, 2, 24).setValues([
    headers,
    ['TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',0,0,'',0,0,0,0,0,0,0,0,0,0,0,0]
  ]);
  return 2;
}

function writeRecurringTotalsRowOnly_(sh, recurringList, applyFormats) {
  const sumM = [0,0,0,0,0,0,0,0,0,0,0,0];
  let sumEq = 0;
  let sumAnn = 0;
  for (let i = 0; i < recurringList.length; i++) {
    const c = recurringList[i];
    if (!c.attivo) continue;
    sumEq += c.equivMensile;
    sumAnn += c.impattoAnnuo;
    for (let m = 0; m < 12; m++) sumM[m] += c.mesi[m];
  }
  sh.getRange(2, 1, 1, 24).setValues([[
    'TOTALE COSTI RICORRENTI ATTIVI','','','','','','','','',
    round2_(sumEq), round2_(sumAnn), ''
  ].concat(sumM.map(round2_))]);
  if (applyFormats) {
    sh.getRange(2, 10, 1, 2).setNumberFormat('#,##0.00');
    sh.getRange(2, 13, 1, 12).setNumberFormat('#,##0.00');
  }
}

function ensureProjectHeaders_(sh, knownLastRow) {
  const lastRow = knownLastRow !== undefined ? knownLastRow : sh.getLastRow();
  if (lastRow >= 3) return lastRow;
  if (lastRow >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return lastRow;
  const headers = [
    'ID_Progetto','Nome_Progetto','Responsabile','Stato','Data_Inizio','Data_Fine_Prevista',
    'Mese_Imputazione_Budget','Budget_Entrate_Previste','Budget_Spese_Previste','Saldo_Previsto',
    'Entrate_Reali','Spese_Reali','Saldo_Reale','Scostamento_Budget','Esito','Note'
  ];
  sh.getRange(1, 1, 2, 16).setValues([
    headers,
    ['TOTALE PROGETTI','','','','','','',0,0,0,0,0,0,0,'In Pareggio','']
  ]);
  return 2;
}

function writeProjectTotalsRowOnly_(sh, projects, applyFormats) {
  const tot = sumProjectsTotals_(projects);
  const totScost = round2_(tot.saldoReale - tot.saldoPrevisto);
  const totEsito = tot.saldoReale > 0.005
    ? (tot.saldoReale >= tot.saldoPrevisto ? 'In Budget / Positivo' : 'Positivo (Sotto Budget)')
    : (tot.saldoReale < -0.005 ? 'Negativo / Deficit' : 'In Pareggio');
  sh.getRange(2, 1, 1, 16).setValues([[
    'TOTALE PROGETTI','','','','','','',
    tot.budgetEntrate, tot.budgetSpese, tot.saldoPrevisto,
    tot.entrateReali, tot.speseReali, tot.saldoReale,
    totScost, totEsito, ''
  ]]);
  if (applyFormats) {
    sh.getRange(2, 8, 1, 7).setNumberFormat('#,##0.00');
  }
}

/**
 * Aggiorna solo le colonne calcolate J:O (6 colonne) dei progetti indicati
 * (oppure di tutti se `affectedIds === null`) + riga 2 totali, senza toccare A:I né P.
 */
function refreshProjectRollupsSelective_(sh, projects, affectedIds, applyFormats) {
  if (!sh) return;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;

  if (lastRow >= 3 && projects.length > 0) {
    if (affectedIds === null) {
      // Riscrittura compatta di J:O preservando eventuali righe vuote intermedie
      const minRow = projects[0].rowIndex;
      const maxRow = projects[projects.length - 1].rowIndex;
      const span = maxRow - minRow + 1;
      const currentBlock = span === projects.length
        ? new Array(span)
        : sh.getRange(minRow, 10, span, 6).getValues();
      for (let i = 0; i < projects.length; i++) {
        const p = projects[i];
        currentBlock[p.rowIndex - minRow] = [
          p.saldoPrevisto, p.entrateReali, p.speseReali, p.saldoReale, p.scostamento, p.esito
        ];
      }
      sh.getRange(minRow, 10, span, 6).setValues(currentBlock);
      if (applyFormats) {
        sh.getRange(minRow, 8, span, 7).setNumberFormat('#,##0.00');
      }
    } else {
      const affectedMap = {};
      for (let i = 0; i < affectedIds.length; i++) affectedMap[String(affectedIds[i]).trim()] = true;
      for (let i = 0; i < projects.length; i++) {
        const p = projects[i];
        if (!affectedMap[p.id]) continue;
        sh.getRange(p.rowIndex, 10, 1, 6).setValues([[
          p.saldoPrevisto, p.entrateReali, p.speseReali, p.saldoReale, p.scostamento, p.esito
        ]]);
      }
    }
  }
  writeProjectTotalsRowOnly_(sh, projects, applyFormats);
}

function ensureMovementHeaders_(sh, knownLastRow) {
  const lastRow = knownLastRow !== undefined ? knownLastRow : sh.getLastRow();
  if (lastRow >= 2) return lastRow;
  if (lastRow >= 1 && String(sh.getRange(1, 1).getValue()).trim() !== '') return lastRow;
  const headers = [
    'ID_Movimento','Data','Anno','Mese','Tipo','Categoria','Descrizione',
    'Controparte','ID_Progetto','Importo_EUR','Metodo_Pagamento',
    'Stato_Pagamento','Ricorrente_Ref','Note'
  ];
  sh.getRange(1, 1, 1, 14).setValues([headers]);
  return 1;
}

/**
 * Scrive una matrice sul foglio senza clearContents() preventivi (sicuro per
 * formule esterne che referenziano il foglio) e applica i formati numerici
 * solo quando richiesto o quando il foglio è nuovo/espanso.
 */
function writeMatrixSmart_(sh, matrix, numCols, formatFn, forceFormats, clearTrailingRows) {
  const prevLastRow = sh.getLastRow();
  const newRows = matrix.length;
  if (newRows > 0) {
    sh.getRange(1, 1, newRows, numCols).setValues(matrix);
  }
  if (clearTrailingRows && prevLastRow > newRows) {
    sh.getRange(newRows + 1, 1, prevLastRow - newRows, numCols).clearContent();
  }
  if (formatFn && (forceFormats || prevLastRow === 0 || prevLastRow < newRows)) {
    formatFn(sh, newRows, numCols);
  }
}

function writeSummarySheets_(csv, params, projects, model, targetYear, targets, forceFormats) {
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const baseYear = tYear - 1;
  const prevYear = tYear - 2;

  // 1. Flusso Cassa CE
  if (targets.flusso) {
    const shFlusso = getSheetFlex_('FLUSSO', true);
    const flussoMatrix = [[
      'Periodo','Anno','Mese_Num','Mese_Nome','Ricavi_Abb_DAL','Ricavi_Abb_Competenza',
      'Altre_Entrate_Manuali','Totale_Entrate_Cassa','Costi_Ricorrenti','Uscite_Manuali_Cassa',
      'Uscite_Progetti_Budget','Totale_Uscite_Cassa','Margine_Cassa_Mensile','Margine_CE_Competenza',
      'Tasse_Stimate','Cassa_Cumulata','Scostamento_vs_Soglia','Stato_Mese'
    ]];
    for (let i = 0; i < model.flowRows.length; i++) {
      const r = model.flowRows[i];
      flussoMatrix.push([
        r.periodo, r.anno, r.meseNum, r.meseNome,
        r.isBudget ? r.ricaviBudgetDal : r.ricaviDal,
        r.ricaviComp, r.isBudget ? r.entrateProgettiBudget : r.altreEntrateManuali,
        r.totaleEntratePreviste, r.costiRicorrenti, r.usciteManuali,
        r.usciteProgettiBudget, r.totaleUscitePreviste,
        r.margineCassa, r.margineCE, r.tasseStimate,
        r.cassaCumulata, r.scostamentoSoglia, r.stato
      ]);
    }
    writeMatrixSmart_(shFlusso, flussoMatrix, 18, function(sh, nRows) {
      if (nRows > 1) sh.getRange(2, 5, nRows - 1, 13).setNumberFormat('#,##0.00');
    }, forceFormats, true);
  }

  // 2. Budget anno target
  if (targets.budget) {
    const shBud = getSheetFlex_('BUDGET', true);
    const budMatrix = [
      ['BUDGET PREVISIONALE ' + tYear + ' - CONTO ECONOMICO E CASSA MENSILE', '', '', '', '', '', '', '', '', '', '', '', '', ''],
      ['Run-Rate FY' + model.baseYear + ' (EUR)', model.runRateBaseYear, 'Crescita ' + tYear + ' %', params.crescitaBudgetPct, 'Budget Ricavi ' + tYear, model.budgetRicaviTotal, 'Cassa Iniziale ' + tYear, model.cassaInizialeTarget, '', '', '', '', '', ''],
      ['Voce'].concat(MESI_BREVE_IT).concat(['Totale'])
    ];

    function pushBudRow_(label, key, isPct, isEndBal) {
      const arr = [];
      let sum = 0;
      for (let m = 0; m < 12; m++) {
        const v = model.budgetRows[m][key];
        arr.push(v);
        sum += v;
      }
      budMatrix.push([label].concat(arr).concat([isPct ? 1 : (isEndBal ? arr[11] : round2_(sum))]));
    }
    pushBudRow_('Quota Stagionalità % (2022–2025)', 'quotaPct', true, false);
    pushBudRow_('Ricavi Abbonamenti Budget ' + tYear + ' (DAL)', 'ricaviBudgetDal', false, false);
    pushBudRow_('Ricavi Già Contrattualizzati ' + tYear + ' (DAL)', 'giaContrattualizzatiDal', false, false);
    pushBudRow_('Gap da Coprire con Nuove Vendite', 'gapNuoveVendite', false, false);
    pushBudRow_('Ricavi Competenza Contrattualizzati (Pro-Rata)', 'compContrattualizzata', false, false);
    pushBudRow_('Altre Entrate da Progetti Previste', 'altreEntrateProgetti', false, false);
    pushBudRow_('Totale Entrate Previste ' + tYear, 'totaleEntrate', false, false);
    pushBudRow_('Costi Ricorrenti Previsti', 'costiRicorrenti', false, false);
    pushBudRow_('Spese da Progetti Previste', 'speseProgetti', false, false);
    pushBudRow_('Totale Uscite Previste ' + tYear, 'totaleUscite', false, false);
    pushBudRow_('Margine Operativo Mensile Previsto', 'margineOperativo', false, false);
    pushBudRow_('Tasse Stimate (su Margine Positivo)', 'tasseStimate', false, false);
    pushBudRow_('Flusso di Cassa Netto Previsto', 'flussoNetto', false, false);
    pushBudRow_('Cassa Cumulata Prevista', 'cassaCumulata', false, true);

    writeMatrixSmart_(shBud, budMatrix, 14, function(sh, nRows) {
      sh.getRange(2, 2).setNumberFormat('#,##0.00');
      sh.getRange(2, 4).setNumberFormat('0.00%');
      sh.getRange(2, 6).setNumberFormat('#,##0.00');
      sh.getRange(2, 8).setNumberFormat('#,##0.00');
      sh.getRange(4, 2, 1, 13).setNumberFormat('0.00%');
      sh.getRange(5, 2, nRows - 4, 13).setNumberFormat('#,##0.00');
    }, forceFormats, false);
  }

  // 3. Dashboard KPI (scrive esattamente A1:D27 senza toccare eventuali note in E+ o righe 28+)
  if (targets.kpi) {
    const shKpi = getSheetFlex_('KPI', true);
    const yPrev = csv.byYearStats[prevYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yBase = csv.byYearStats[baseYear] || { dal: 0, comp: 0, nAbb: 0, clientiUnici: 0, ticketMedioPos: 0 };
    const yTarget = csv.byYearStats[tYear] || { dal: 0, comp: 0 };
    let cBaseEnd = 0;
    for (let i = 0; i < model.flowRows.length; i++) {
      const fr = model.flowRows[i];
      if (fr.anno === baseYear && fr.meseNum === 12) { cBaseEnd = fr.cassaCumulata; break; }
    }
    const cTargetEnd = (model.budgetRows[11] || {}).cassaCumulata || 0;
    const projTot = sumProjectsTotals_(projects);

    const kpiBlock = [
      ['PARAMETRI CONFIGURABILI', 'Valore', 'Note', ''],
      ['Cassa Iniziale (01/01/2025)', params.cassaIniziale, 'Saldo iniziale editabile (EUR)', ''],
      ['Crescita Ricavi Budget ' + tYear + ' %', params.crescitaBudgetPct, 'Driver crescita su Run-Rate ' + baseYear, ''],
      ['Aliquota Fiscale Stimata %', params.aliquotaFiscalePct, 'Impatto fiscale su margine positivo', ''],
      ['Soglia Alert Cassa Minima (EUR)', params.sogliaCassaMinima, 'Soglia minima di liquidità', ''],
      ['Run-Rate Stagionalizzato FY' + baseYear, model.runRateBaseYear, 'Stima automatica FY' + baseYear + ' (Gen-Nov + Dic stagionalizzato)', ''],
      ['ALERT AUDIT CSV (' + csv.audit.refDate + ')', 'Metrica', 'Dettaglio Riconciliazione', ''],
      ['Righe Duplicate Esatte', csv.audit.duplicateCount, 'Somma € ' + round2_(csv.audit.duplicateSum), ''],
      ['Righe con Valore €0,00', csv.audit.zeroCount, 'Inclusi omaggi, Drop In e Gift', ''],
      ['Righe con Data DAL Futura', csv.audit.futureCount, 'Valore € ' + round2_(csv.audit.futureSum), ''],
      ['Contratti Attivi', csv.audit.activeCount, csv.audit.activeUniqueClients + ' clienti unici | € ' + csv.audit.activeValue + ' (' + csv.audit.expiryBuckets.le30.count + ' scad. <=30gg)', ''],
      ['Residuo Competenza 2028+', csv.compBeyond2027, 'Quota pro-rata oltre 2027', ''],
      ['Celle VALORE corrotte (Durata)', csv.corruptedDurationCount, csv.corruptedDurationCount ? 'Usare Importa CSV nella Web App!' : 'OK - tutte numeriche', ''],
      ['QUADRO KPI RIEPILOGATIVO', 'Valore', 'Confronto / Target', 'Fonte / Stato'],
      ['Ricavi Storici Totali CSV (DAL)', csv.totalDal, csv.totalComp, 'Quadratura diff: € ' + round2_(csv.totalDal - csv.totalComp)],
      ['Ricavi ' + prevYear + ' (DAL)', yPrev.dal, yPrev.nAbb, yPrev.clientiUnici + ' clienti unici'],
      ['Ricavi ' + baseYear + ' Consuntivo (DAL)', yBase.dal, yPrev.dal ? round4_(yBase.dal / yPrev.dal - 1) : 0, yBase.nAbb + ' abb. | ' + yBase.clientiUnici + ' clienti'],
      ['Ricavi ' + baseYear + ' Competenza Pro-Rata', yBase.comp, yPrev.comp ? round4_(yBase.comp / yPrev.comp - 1) : 0, 'Pro-rata DAL–AL'],
      ['Stima FY' + baseYear + ' Stagionalizzata', model.runRateBaseYear, yPrev.dal ? round4_(model.runRateBaseYear / yPrev.dal - 1) : 0, 'Gen–Nov + Dic stagionalizzato'],
      ['Budget Ricavi ' + tYear + ' (DAL)', model.budgetRicaviTotal, params.crescitaBudgetPct, 'Target su Run-Rate ' + baseYear],
      ['Ricavi Contrattualizzati ' + tYear + ' (Comp.)', yTarget.comp || 0, model.budgetRicaviTotal ? round4_((yTarget.comp || 0) / model.budgetRicaviTotal) : 0, 'Copertura da contratti attivi'],
      ['Ticket Medio ' + baseYear + ' (Positivo)', yBase.ticketMedioPos, yPrev.ticketMedioPos, 'vs ' + prevYear],
      ['Valore Contratti Attivi', csv.audit.activeValue, csv.audit.activeCount, 'Contratti attivi non terminati'],
      ['Costi Ricorrenti Annui Stimati', model.recAnnualTotal, round2_(model.recAnnualTotal / 12), 'Equivalente mensile in col. C (attivi dal 2026)'],
      ['Saldo Progetti (Previsto vs Reale)', projTot.saldoPrevisto, projTot.saldoReale, projects.length + ' progetti registrati'],
      ['Cassa Cumulata Fine ' + baseYear, cBaseEnd, params.sogliaCassaMinima, cBaseEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia'],
      ['Cassa Cumulata Prevista Fine ' + tYear, cTargetEnd, round2_(cTargetEnd - cBaseEnd), cTargetEnd >= params.sogliaCassaMinima ? 'Sopra Soglia' : 'Sotto Soglia']
    ];
    writeMatrixSmart_(shKpi, kpiBlock, 4, function(sh) {
      sh.getRange(2, 2).setNumberFormat('#,##0.00');
      sh.getRange(3, 2, 2, 1).setNumberFormat('0.00%');
      sh.getRange(5, 2, 2, 1).setNumberFormat('#,##0.00');
      sh.getRange(15, 2, 13, 1).setNumberFormat('#,##0.00');
      sh.getRange(17, 3, 5, 1).setNumberFormat('0.00%');
    }, forceFormats, false);
  }

  // 4. Matrice Stagionalità (dipende SOLO da Import CSV / targetYear)
  if (targets.stagionalita) {
    const shStag = getSheetFlex_('STAGIONALITA', true);
    const maxStagYear = Math.max(2027, tYear);
    const yrs = [];
    for (let y = 2018; y <= maxStagYear; y++) yrs.push(y);
    const numStagCols = yrs.length + 3;
    const stagRows = [];
    stagRows.push(['Mese (Competenza Pro-Rata)'].concat(yrs.map(String)).concat(['Totale Riga', '']));
    for (let m = 0; m < 12; m++) {
      let rSum = 0;
      const row = [MESI_IT[m]];
      for (let yi = 0; yi < yrs.length; yi++) {
        const v = round2_((csv.compByYearMonth[String(yrs[yi])] || [])[m] || 0);
        row.push(v); rSum += v;
      }
      row.push(round2_(rSum), '');
      stagRows.push(row);
    }
    const compTotRow = ['Totale Anno (Competenza)'];
    let compGrand = 0;
    for (let yi = 0; yi < yrs.length; yi++) {
      const arr = csv.compByYearMonth[String(yrs[yi])] || [];
      let v = 0;
      for (let m = 0; m < arr.length; m++) v += arr[m];
      v = round2_(v);
      compTotRow.push(v); compGrand += v;
    }
    compTotRow.push(round2_(compGrand), '');
    stagRows.push(compTotRow);

    const reconRow = ['Residuo Competenza 2028+', csv.compBeyond2027, 'Totale Riconciliato', csv.totalComp, 'Diff vs DAL', round2_(csv.totalDal - csv.totalComp)];
    while (reconRow.length < numStagCols) reconRow.push('');
    stagRows.push(reconRow);

    stagRows.push(['Mese (DAL / Cassa Abb.)'].concat(yrs.map(String)).concat(['Totale Riga', 'Quota Media % (2022-2025)']));
    for (let m = 0; m < 12; m++) {
      let rSum = 0;
      const row = [MESI_IT[m]];
      for (let yi = 0; yi < yrs.length; yi++) {
        const v = round2_((csv.dalByYearMonth[String(yrs[yi])] || [])[m] || 0);
        row.push(v); rSum += v;
      }
      row.push(round2_(rSum), model.seasonalityWeights[m]);
      stagRows.push(row);
    }
    const dalTotRow = ['Totale Anno (DAL)'];
    let dalGrand = 0;
    for (let yi = 0; yi < yrs.length; yi++) {
      const arr = csv.dalByYearMonth[String(yrs[yi])] || [];
      let v = 0;
      for (let m = 0; m < arr.length; m++) v += arr[m];
      v = round2_(v);
      dalTotRow.push(v); dalGrand += v;
    }
    dalTotRow.push(round2_(dalGrand), 1);
    stagRows.push(dalTotRow);

    const prevCols = shStag.getLastColumn();
    writeMatrixSmart_(shStag, stagRows, numStagCols, function(sh) {
      sh.getRange(2, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00');
      sh.getRange(17, 2, 13, yrs.length + 1).setNumberFormat('#,##0.00');
      sh.getRange(17, numStagCols, 13, 1).setNumberFormat('0.00%');
    }, forceFormats || prevCols !== numStagCols, true);
    if (prevCols > numStagCols) {
      shStag.getRange(1, numStagCols + 1, Math.max(shStag.getLastRow(), stagRows.length), prevCols - numStagCols).clearContent();
    }
  }

  // 5. Ricavi Storici CSV (dipende SOLO da Import CSV / targetYear)
  if (targets.ricaviStorici) {
    const shRic = getSheetFlex_('RICAVI_STORICI', true);
    const maxRicYear = Math.max(2027, tYear);
    const yrs = [];
    for (let y = 2018; y <= maxRicYear; y++) yrs.push(y);
    const catYrs = [baseYear - 4, baseYear - 3, baseYear - 2, baseYear - 1, baseYear];

    const ricRows = [];
    ricRows.push(['Abbonamento (Top ' + baseYear + ')', 'N_Contratti', 'Ricavi_EUR', 'Media_EUR', 'Quota % su Totale ' + baseYear, '', '', '']);
    const totBase = (csv.byYearStats[baseYear] || {}).dal || 0;
    (csv.topAbbYear[String(baseYear)] || []).slice(0, 12).forEach(function(a) {
      ricRows.push([a.nome, a.count, a.sum, a.avg, totBase ? round4_(a.sum / totBase) : 0, '', '', '']);
    });
    ricRows.push(['Anno', 'N_Abb', 'Righe_Zero', 'Clienti_Unici', 'Ricavi_DAL', 'Ricavi_Competenza', 'Ticket_Medio', 'Ticket_Medio_Positivo']);
    yrs.forEach(function(y) {
      const st = csv.byYearStats[y] || { nAbb: 0, zeroRows: 0, clientiUnici: 0, dal: 0, comp: 0, ticketMedio: 0, ticketMedioPos: 0 };
      ricRows.push([y, st.nAbb, st.zeroRows, st.clientiUnici, st.dal, st.comp, st.ticketMedio, st.ticketMedioPos]);
    });
    ricRows.push(['Categoria', String(catYrs[0]), String(catYrs[1]), String(catYrs[2]), String(catYrs[3]), String(catYrs[4]), 'Quota % ' + baseYear, 'Var % ' + prevYear + '-' + baseYear]);
    CATEGORIE_ABB_ORDER.forEach(function(cat) {
      const m = csv.byCategoryYear[cat] || {};
      const vPrev = round2_(m[prevYear] || 0);
      const vBase = round2_(m[baseYear] || 0);
      ricRows.push([
        cat,
        round2_(m[catYrs[0]] || 0),
        round2_(m[catYrs[1]] || 0),
        round2_(m[catYrs[2]] || 0),
        vPrev,
        vBase,
        totBase ? round4_(vBase / totBase) : 0,
        vPrev ? round4_(vBase / vPrev - 1) : 0
      ]);
    });
    ricRows.push(['Scadenza Contratti Attivi', 'N_Contratti', 'Valore_EUR', 'Quota % Valore', '', '', '', '']);
    const actTot = csv.audit.activeValue || 0;
    [
      ['<=30 gg', csv.audit.expiryBuckets.le30],
      ['31-60 gg', csv.audit.expiryBuckets.b31_60],
      ['61-90 gg', csv.audit.expiryBuckets.b61_90],
      ['>90 gg', csv.audit.expiryBuckets.gt90]
    ].forEach(function(b) {
      ricRows.push([b[0], b[1].count, b[1].val, actTot ? round4_(b[1].val / actTot) : 0, '', '', '', '']);
    });

    writeMatrixSmart_(shRic, ricRows, 8, function(sh) {
      const topCount = Math.min(12, (csv.topAbbYear[String(baseYear)] || []).length);
      if (topCount > 0) {
        sh.getRange(2, 3, topCount, 2).setNumberFormat('#,##0.00');
        sh.getRange(2, 5, topCount, 1).setNumberFormat('0.00%');
      }
      const yrStart = 2 + topCount + 1;
      sh.getRange(yrStart, 5, yrs.length, 4).setNumberFormat('#,##0.00');
      const catStart = yrStart + yrs.length + 1;
      sh.getRange(catStart, 2, CATEGORIE_ABB_ORDER.length, 5).setNumberFormat('#,##0.00');
      sh.getRange(catStart, 7, CATEGORIE_ABB_ORDER.length, 2).setNumberFormat('0.00%');
      const expStart = catStart + CATEGORIE_ABB_ORDER.length + 1;
      sh.getRange(expStart, 3, 4, 1).setNumberFormat('#,##0.00');
      sh.getRange(expStart, 4, 4, 1).setNumberFormat('0.00%');
    }, forceFormats, true);
  }
}

/**
 * Ricalcolo completo e sincrono di tutti i fogli (menu Sheets o pulsante "Sincronizza Fogli").
 * Ritorna anche `data` così il frontend aggiornato può evitare un secondo roundtrip.
 */
function syncAllSummarySheets(targetYear, forceCsvRefresh) {
  const startMs = Date.now();
  const tYear = parseInt(targetYear, 10) || DASH_CONFIG.DEFAULT_TARGET_YEAR;
  const doForceCsv = (forceCsvRefresh === undefined) ? true : !!forceCsvRefresh;

  const params = readConfigParams_();
  const csvRes = getCsvSummaryCached_(doForceCsv);
  const csv = csvRes.summary;
  const recurring = readRecurringCosts_();
  const movements = readCashMovements_();
  const projects = readProjects_(movements);
  const model = buildFinancialModel_(csv, params, recurring, movements, projects, tYear);

  const shRec = getSheetFlex_('RICORRENTI', false);
  if (shRec && shRec.getLastRow() >= 2) writeRecurringTotalsRowOnly_(shRec, recurring, true);

  const shProj = getSheetFlex_('PROGETTI', false);
  if (shProj && shProj.getLastRow() >= 2) refreshProjectRollupsSelective_(shProj, projects, null, true);

  writeSummarySheets_(csv, params, projects, model, tYear, {
    flusso: true,
    budget: true,
    kpi: true,
    stagionalita: true,
    ricaviStorici: true
  }, true);

  clearDashboardCache();
  const updatedAt = Utilities.formatDate(new Date(), DASH_CONFIG.TIMEZONE, 'dd/MM/yyyy HH:mm:ss');
  return {
    ok: true,
    updatedAt: updatedAt,
    data: buildPayload_(tYear, csv, params, recurring, movements, projects, model, startMs, csvRes.cacheHit, false)
  };
}
