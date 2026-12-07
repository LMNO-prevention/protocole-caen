/**
 * Borne de signature du protocole de sécurité chargement / déchargement
 * Leroy Merlin – Caen
 *
 * Web app Google Apps Script : sert l'interface tablette (Index.html) et archive chaque protocole
 * signé (PDF) dans Drive, avec envoi d'une copie par e-mail si le chauffeur a renseigné son adresse.
 *
 * Installation : voir LISEZ-MOI.md
 */

/* ===================================================================
 *  CONFIGURATION  –  seules ces valeurs sont à adapter
 * =================================================================== */
var CONFIG = {
  STORE_NAME: 'Leroy Merlin Caen',
  INTERNAL_PHONE: '02.79.65.00.84',                         // N° interne de secours du magasin de Caen, affiché dans les consignes « Secours » (vide = ligne non affichée)

  // Clé d'accès : l'adresse de la borne se termine par ?k=<clé>. Empêche qu'un tiers qui
  // trouverait le lien puisse remplir le Drive ou envoyer des mails depuis votre compte.
  // Changez-la avant la mise en service (lettres/chiffres/tirets).
  ACCESS_KEY: 'CAEN-7k4q9x2m',

  // Dossier d'archivage Drive. Laisser vide : le dossier ARCHIVE_FOLDER_NAME est créé automatiquement
  // dans « Mon Drive » au premier lancement de setup(). Dossier existant / Drive partagé : coller l'ID du dossier (à renseigner pour Caen).
  ARCHIVE_FOLDER_ID: '1SmxtT0zvXZOfVYKUkQx5L9zWghXG85A2',
  ARCHIVE_FOLDER_NAME: 'Protocoles sécurité chauffeurs - Caen',

  // Mise à jour du plan sans toucher au code : déposer le nouveau plan (JPEG/PNG) dans Drive
  // et coller ici l'ID du fichier. Vide = plan intégré (Caen V5.0 du 10/04/2025).
  PLAN_FILE_ID: '',

  // Registre des chauffeurs (Google Sheets). Vide = le fichier « Registre chauffeurs - Caen » est créé
  // automatiquement dans le dossier d'archivage au premier enregistrement (ou via setup()).
  // Pour utiliser un tableau existant : coller ici son ID (la partie entre /d/ et /edit dans l'URL).
  SHEET_ID: '1YfSmpvjms4XY9-OA05JUuLsMO8ijGbtAUUTPMcFVYFQ',
  SHEET_NAME: 'Registre chauffeurs - Caen',

  // Chauffeurs déjà venus : un chauffeur retrouvé dans le registre n'a pas à signer à nouveau.
  KNOWN_ENABLED: true,
  KNOWN_VALID_MONTHS: 12,                    // durée de validité d'une signature
  PROTOCOL_VERSION: 'V5.0-2025-04-10',       // à changer quand le protocole / le plan est mis à jour : tout le monde re-signe
  VISITS_SHEET_NAME: 'Passages',             // onglet du registre qui trace chaque nouveau passage sans signature

  MAIL_FROM_NAME: 'Leroy Merlin Caen',
  MAIL_BCC: '',                              // adresse interne en copie cachée (facultatif)

  IDLE_SECONDS: 150,                         // retour automatique à l'accueil après inactivité
  DOWNLOAD_LINK_DAYS: 7,                     // validité du lien de téléchargement envoyé par SMS

  // SMS (facultatif, désactivé tant qu'aucun prestataire n'est choisi).
  // Les identifiants se saisissent dans Paramètres du projet > Propriétés du script, pas ici.
  SMS: { ENABLED: false, PROVIDER: 'twilio' } // 'twilio' ou 'brevo'
};

var MAX_PDF_BYTES = 8 * 1024 * 1024;
var TZ = 'Europe/Paris';

/* ===================================================================
 *  Web app
 * =================================================================== */
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.dl) return downloadPage_(p.dl);
  if (!keyOk_(p.k)) {
    return HtmlService.createHtmlOutput('<h3 style="font-family:sans-serif">Accès refusé / Access denied</h3>')
      .setTitle('Accès refusé');
  }
  var t = HtmlService.createTemplateFromFile('Index');
  t.key = p.k || '';
  return t.evaluate()
    .setTitle('Protocole de sécurité – ' + CONFIG.STORE_NAME)
    .addMetaTag('viewport', 'width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function include(name) {
  return HtmlService.createHtmlOutputFromFile(name).getContent();
}

function keyOk_(k) {
  return !CONFIG.ACCESS_KEY || String(k || '') === CONFIG.ACCESS_KEY;
}

/** Appels de la version PWA (GitHub Pages) : POST JSON {fn, args} -> JSON {result} ou {error}. */
function doPost(e) {
  var out;
  try {
    var req = JSON.parse(e.postData.contents);
    var allowed = { getConfig: getConfig, getKnown: getKnown, saveProtocol: saveProtocol, recordVisit: recordVisit };
    if (!Object.prototype.hasOwnProperty.call(allowed, req.fn)) throw new Error('ERR_FN');
    out = { result: allowed[req.fn].apply(null, req.args || []) };
  } catch (err) {
    out = { error: String((err && err.message) || err) };
  }
  return ContentService.createTextOutput(JSON.stringify(out)).setMimeType(ContentService.MimeType.JSON);
}

/** Réglages envoyés à l'interface. */
function getConfig(key) {
  if (!keyOk_(key)) throw new Error('ERR_KEY');
  return {
    storeName: CONFIG.STORE_NAME,
    internalPhone: CONFIG.INTERNAL_PHONE,
    smsEnabled: !!(CONFIG.SMS && CONFIG.SMS.ENABLED),
    idleSeconds: CONFIG.IDLE_SECONDS,
    knownEnabled: !!CONFIG.KNOWN_ENABLED,
    validMonths: CONFIG.KNOWN_VALID_MONTHS
  };
}

/** Plan de circulation sous forme de data-URL (fichier Drive si PLAN_FILE_ID, sinon plan intégré). */
function getPlan(key) {
  if (!keyOk_(key)) throw new Error('ERR_KEY');
  if (CONFIG.PLAN_FILE_ID) {
    var blob = DriveApp.getFileById(CONFIG.PLAN_FILE_ID).getBlob();
    var mime = blob.getContentType();
    if (mime === 'application/pdf') throw new Error('Le plan doit être une image (JPEG ou PNG), pas un PDF.');
    return 'data:' + mime + ';base64,' + Utilities.base64Encode(blob.getBytes());
  }
  return 'data:image/jpeg;base64,' + include('PlanData').replace(/\s+/g, '');
}

/* ===================================================================
 *  Enregistrement d'un protocole signé
 * =================================================================== */
function saveProtocol(p) {
  try {
    if (!p || !keyOk_(p.key)) return { ok: false, error: 'ERR_KEY' };

    // Doublon (renvoi après coupure réseau) : on renvoie le résultat déjà obtenu
    var cache = CacheService.getScriptCache();
    var uid = String(p.uid || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    if (!uid) return { ok: false, error: 'ERR_UID' };
    var prev = cache.get('uid_' + uid);
    if (prev) return JSON.parse(prev);

    // Garde-fou anti-abus : 80 enregistrements / 10 minutes maximum
    var n = Number(cache.get('rl') || 0);
    if (n >= 80) return { ok: false, error: 'ERR_RATE' };
    cache.put('rl', String(n + 1), 600);

    var d = validate_(p);
    if (d.error) return { ok: false, error: d.error };

    var now = new Date();
    var folder = monthFolder_(now);
    var name = fileName_(now, d);
    var blob = Utilities.newBlob(d.bytes, 'application/pdf', name);
    var file = folder.createFile(blob);
    file.setDescription([
      'Protocole de sécurité – ' + CONFIG.STORE_NAME,
      'Chauffeur : ' + d.first + ' ' + d.last,
      'Société : ' + d.company,
      'Téléphone : ' + (d.phone || '—'),
      'E-mail : ' + (d.email || '—'),
      'Langue : ' + d.langName,
      'Signé le : ' + d.when + ' (heure tablette)'
    ].join('\n'));

    var res = { ok: true, id: file.getId(), name: name, mailed: false, sms: false };

    if (d.email) {
      try { mail_(d, blob); res.mailed = true; }
      catch (err) { console.error('Mail non envoyé : ' + err); }
    }
    if (d.phone && CONFIG.SMS && CONFIG.SMS.ENABLED) {
      try { sms_(d, file); res.sms = true; }
      catch (err) { console.error('SMS non envoyé : ' + err); }
    }

    try { log_(now, d, file, res); }
    catch (err) { console.error('Registre Sheets non mis à jour : ' + err); }

    cache.put('uid_' + uid, JSON.stringify(res), 21600);
    return res;
  } catch (err) {
    console.error(err && err.stack || err);
    throw err;      // erreur inattendue : la tablette garde le protocole en file d'attente et réessaie
  }
}

/* ---------- Registre Google Sheets ---------- */
var SHEET_HEADERS = ['Date / heure (serveur)', 'Date / heure (tablette)', 'Nom', 'Prénom', 'Société de transport',
  'Téléphone', 'E-mail pro', 'Refuse l\'e-mail', 'Langue', 'Informations complémentaires', 'PDF signé', 'Mail envoyé', 'SMS envoyé', 'Version protocole', 'ID fichier PDF'];

function sheet_() {
  var props = PropertiesService.getScriptProperties();
  var id = CONFIG.SHEET_ID || props.getProperty('SHEET_ID');
  var ss = null;
  if (id) {
    try { ss = SpreadsheetApp.openById(id); }
    catch (e) { if (CONFIG.SHEET_ID) throw new Error('Registre inaccessible (SHEET_ID) : ' + e); }
  }
  if (!ss) {
    ss = SpreadsheetApp.create(CONFIG.SHEET_NAME);
    try { DriveApp.getFileById(ss.getId()).moveTo(rootFolder_()); } catch (e) { console.error('Déplacement du registre : ' + e); }
    props.setProperty('SHEET_ID', ss.getId());
  }
  var sh = ss.getSheets()[0];
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1, SHEET_HEADERS.length).setValues([SHEET_HEADERS])
      .setFontWeight('bold').setBackground('#62bb46').setFontColor('#ffffff');
    sh.setFrozenRows(1);
    sh.setColumnWidths(1, 2, 150); sh.setColumnWidths(3, 5, 150); sh.setColumnWidth(10, 260); sh.setColumnWidth(11, 200);
  }
  if (sh.getLastRow() > 0 && !sh.getRange(1, 14).getValue()) {       // registre créé avant l'option « déjà venus »
    sh.getRange(1, 14, 1, 2).setValues([[SHEET_HEADERS[13], SHEET_HEADERS[14]]])
      .setFontWeight('bold').setBackground('#62bb46').setFontColor('#ffffff');
  }
  return sh;
}

function log_(now, d, file, res) {
  var safe = function (v) { v = String(v == null ? '' : v); return /^[=@]/.test(v) ? "'" + v : v; };
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var sh = sheet_();
    var row = sh.getLastRow() + 1;
    sh.getRange(row, 1, 1, 10).setNumberFormat('@').setValues([[
      Utilities.formatDate(now, TZ, 'dd/MM/yyyy HH:mm:ss'), d.when, safe(d.last), safe(d.first), safe(d.company),
      d.phone, safe(d.email), d.noMail ? 'Oui' : 'Non', d.langName, safe(d.extra)
    ]]);
    sh.getRange(row, 11).setFormula('=HYPERLINK("' + file.getUrl() + '","Ouvrir le PDF")');
    sh.getRange(row, 12, 1, 4).setNumberFormat('@')
      .setValues([[res.mailed ? 'Oui' : 'Non', res.sms ? 'Oui' : 'Non', CONFIG.PROTOCOL_VERSION, file.getId()]]);
  } finally { lock.releaseLock(); }
}

/* ---------- Chauffeurs déjà venus ---------- */
function norm_(t) {
  return String(t == null ? '' : t).normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9\u0400-\u04ff]+/g, ' ').trim();
}
function parseFr_(t) {      // « dd/MM/yyyy HH:mm:ss » -> Date
  if (Object.prototype.toString.call(t) === '[object Date]') return isNaN(t) ? null : t;
  var m = /^(\d{2})\/(\d{2})\/(\d{4})(?: (\d{2}):(\d{2}))?/.exec(String(t || ''));
  return m ? new Date(+m[3], +m[2] - 1, +m[1], +(m[4] || 0), +(m[5] || 0)) : null;
}

/** Chauffeurs ayant une signature valide : { c: société, n: nom, p: prénom, d: date de signature, u: valable jusqu'au, f: id PDF }.
 *  Aucune donnée de contact (téléphone, e-mail) n'est envoyée à la tablette. */
function knownList_() {
  var sh = sheet_(), last = sh.getLastRow();
  if (last < 2) return [];
  var rows = sh.getRange(2, 1, last - 1, 15).getValues();
  var limit = new Date(); limit.setMonth(limit.getMonth() - CONFIG.KNOWN_VALID_MONTHS);
  var best = {};
  rows.forEach(function (r) {
    var dt = parseFr_(r[0]); if (!dt || dt < limit) return;
    var ver = String(r[13] || ''); if (ver && ver !== CONFIG.PROTOCOL_VERSION) return;   // ligne sans version = ancienne saisie V4.0
    var k = norm_(r[4]) + '|' + norm_(r[2]) + '|' + norm_(r[3]);
    if (!norm_(r[2]) || !norm_(r[3]) || !norm_(r[4])) return;
    if (!best[k] || best[k].t < dt) {
      var until = new Date(dt); until.setMonth(until.getMonth() + CONFIG.KNOWN_VALID_MONTHS);
      best[k] = { t: dt, c: String(r[4]), n: String(r[2]), p: String(r[3]),
        d: Utilities.formatDate(dt, TZ, 'dd/MM/yyyy'), u: Utilities.formatDate(until, TZ, 'dd/MM/yyyy'), f: String(r[14] || '') };
    }
  });
  return Object.keys(best).map(function (k) { var o = best[k]; delete o.t; return o; })
    .sort(function (a, b) { return a.c.localeCompare(b.c) || a.n.localeCompare(b.n) || a.p.localeCompare(b.p); });
}

function getKnown(key) {
  if (!keyOk_(key)) throw new Error('ERR_KEY');
  if (!CONFIG.KNOWN_ENABLED) return [];
  return knownList_();
}

/** Nouveau passage d'un chauffeur déjà enregistré : trace dans l'onglet « Passages », sans nouveau PDF. */
function recordVisit(p) {
  try {
    if (!p || !keyOk_(p.key) || !CONFIG.KNOWN_ENABLED) return { ok: false, error: 'ERR_KEY' };
    var cache = CacheService.getScriptCache();
    var uid = String(p.uid || '').replace(/[^A-Za-z0-9]/g, '').slice(0, 40);
    if (!uid) return { ok: false, error: 'ERR_UID' };
    if (cache.get('uid_' + uid)) return JSON.parse(cache.get('uid_' + uid));
    var n = Number(cache.get('rl') || 0);
    if (n >= 80) return { ok: false, error: 'ERR_RATE' };
    cache.put('rl', String(n + 1), 600);

    var k = norm_(p.company) + '|' + norm_(p.last) + '|' + norm_(p.first);
    var hit = knownList_().filter(function (o) { return norm_(o.c) + '|' + norm_(o.n) + '|' + norm_(o.p) === k; })[0];
    if (!hit) return { ok: false, error: 'ERR_UNKNOWN' };        // signature expirée / absente : la tablette repasse par le parcours complet

    var now = new Date();
    var lock = LockService.getScriptLock(); lock.waitLock(20000);
    try {
      var ss = sheet_().getParent();
      var sh = ss.getSheetByName(CONFIG.VISITS_SHEET_NAME);
      if (!sh) {
        sh = ss.insertSheet(CONFIG.VISITS_SHEET_NAME);
        sh.getRange(1, 1, 1, 7).setValues([['Date / heure (serveur)', 'Date / heure (tablette)', 'Nom', 'Prénom', 'Société de transport', 'Langue', 'Protocole signé le']])
          .setFontWeight('bold').setBackground('#62bb46').setFontColor('#ffffff');
        sh.setFrozenRows(1); sh.setColumnWidths(1, 7, 160);
      }
      var row = sh.getLastRow() + 1;
      var s = function (v, m) { v = String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, m); return /^[=@]/.test(v) ? "'" + v : v; };
      sh.getRange(row, 1, 1, 6).setNumberFormat('@').setValues([[Utilities.formatDate(now, TZ, 'dd/MM/yyyy HH:mm:ss'),
        s(p.when, 30), hit.n, hit.p, hit.c, s(p.langName, 30)]]);
      if (hit.f) sh.getRange(row, 7).setFormula('=HYPERLINK("https://drive.google.com/file/d/' + hit.f + '/view","' + hit.d + '")');
      else sh.getRange(row, 7).setValue(hit.d);
    } finally { lock.releaseLock(); }
    var res = { ok: true };
    cache.put('uid_' + uid, JSON.stringify(res), 21600);
    return res;
  } catch (err) {
    console.error(err && err.stack || err);
    throw err;
  }
}

function validate_(p) {
  var s = function (v, max) { return String(v == null ? '' : v).replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, max); };
  var d = {
    last: s(p.last, 80), first: s(p.first, 80), company: s(p.company, 120),
    phone: s(p.phone, 30).replace(/[^0-9+()\-.\s]/g, ''), email: s(p.email, 120),
    extra: s(p.extra, 500), noMail: p.noMail === true || p.noMail === 'true', lang: s(p.lang, 5), langName: s(p.langName, 30), when: s(p.when, 30)
  };
  if (!d.last || !d.first || !d.company) return { error: 'ERR_FIELDS' };
  if (d.email && !/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(d.email)) return { error: 'ERR_EMAIL' };
  var b64 = String(p.pdf || '');
  if (!b64 || b64.length > MAX_PDF_BYTES * 1.4) return { error: 'ERR_PDF' };
  var bytes = Utilities.base64Decode(b64);
  if (bytes.length < 1000 || bytes.length > MAX_PDF_BYTES) return { error: 'ERR_PDF' };
  if (bytes[0] !== 37 || bytes[1] !== 80 || bytes[2] !== 68 || bytes[3] !== 70) return { error: 'ERR_PDF' };  // %PDF
  d.bytes = bytes;
  return d;
}

function fileName_(now, d) {
  var slug = function (t) {
    return String(t).normalize('NFC').replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'x';
  };
  return Utilities.formatDate(now, TZ, 'yyyy-MM-dd_HH\'h\'mm') + '_' + slug(d.company) + '_' + slug(d.last) + '_' + slug(d.first) + '.pdf';
}

/* ---------------------------------------------------------------- Drive */
function rootFolder_() {
  var props = PropertiesService.getScriptProperties();
  var id = CONFIG.ARCHIVE_FOLDER_ID || props.getProperty('ARCHIVE_FOLDER_ID');
  if (CONFIG.ARCHIVE_FOLDER_ID) {
    // Dossier imposé (ex. Drive partagé) : jamais de création de secours, on échoue clairement.
    try { return DriveApp.getFolderById(CONFIG.ARCHIVE_FOLDER_ID); }
    catch (e) { throw new Error('Dossier d\'archivage inaccessible (ID ' + CONFIG.ARCHIVE_FOLDER_ID + ') : le compte qui déploie doit y avoir accès en modification.'); }
  }
  if (id) {
    try { return DriveApp.getFolderById(id); } catch (e) { /* dossier supprimé : on le recrée */ }
  }
  var it = DriveApp.getFoldersByName(CONFIG.ARCHIVE_FOLDER_NAME);
  var f = it.hasNext() ? it.next() : DriveApp.createFolder(CONFIG.ARCHIVE_FOLDER_NAME);
  props.setProperty('ARCHIVE_FOLDER_ID', f.getId());
  return f;
}

/** Un sous-dossier par mois (AAAA-MM) pour garder l'archive lisible. */
function monthFolder_(now) {
  var root = rootFolder_();
  var label = Utilities.formatDate(now, TZ, 'yyyy-MM');
  var it = root.getFoldersByName(label);
  return it.hasNext() ? it.next() : root.createFolder(label);
}

/* ---------------------------------------------------------------- Mail */
function mail_(d, blob) {
  var subject = 'Protocole de sécurité chargement/déchargement – ' + CONFIG.STORE_NAME;
  var body = 'Bonjour ' + d.first + ',\n\n' +
    'Veuillez trouver en pièce jointe la copie du protocole de sécurité chargement / déchargement que vous avez signé ' +
    'sur le site ' + CONFIG.STORE_NAME + '.\n\n' +
    'Hello ' + d.first + ',\n\nPlease find attached a copy of the loading / unloading security protocol you signed at ' +
    CONFIG.STORE_NAME + '.\n\n' + CONFIG.STORE_NAME;
  var opts = { to: d.email, subject: subject, body: body, name: CONFIG.MAIL_FROM_NAME, attachments: [blob], noReply: true };
  if (CONFIG.MAIL_BCC) opts.bcc = CONFIG.MAIL_BCC;
  MailApp.sendEmail(opts);
}

/* ---------------------------------------------------------------- SMS (facultatif) */
function sms_(d, file) {
  var token = Utilities.getUuid().replace(/-/g, '');
  var props = PropertiesService.getScriptProperties();
  props.setProperty('dl_' + token, file.getId() + '|' + (Date.now() + CONFIG.DOWNLOAD_LINK_DAYS * 86400000));
  purgeTokens_();
  var link = ScriptApp.getService().getUrl() + '?dl=' + token;
  var text = CONFIG.STORE_NAME + ' – protocole sécurité signé / signed safety protocol : ' + link;
  var to = toE164_(d.phone);
  if (!to) throw new Error('Numéro invalide');
  var pr = CONFIG.SMS.PROVIDER;
  if (pr === 'twilio') smsTwilio_(to, text);
  else if (pr === 'brevo') smsBrevo_(to, text);
  else throw new Error('Prestataire SMS inconnu : ' + pr);
}

/** France par défaut : 06 12 34 56 78 → +33612345678 ; +xx… et 00xx… conservés. */
function toE164_(raw) {
  var t = String(raw).replace(/[^\d+]/g, '');
  if (t.indexOf('00') === 0) t = '+' + t.slice(2);
  if (t.charAt(0) === '+') return /^\+\d{8,15}$/.test(t) ? t : '';
  if (/^0\d{9}$/.test(t)) return '+33' + t.slice(1);
  return '';
}

function smsTwilio_(to, text) {
  var pr = PropertiesService.getScriptProperties();
  var sid = pr.getProperty('TWILIO_SID'), tok = pr.getProperty('TWILIO_TOKEN'), from = pr.getProperty('TWILIO_FROM');
  if (!sid || !tok || !from) throw new Error('Identifiants Twilio manquants');
  var r = UrlFetchApp.fetch('https://api.twilio.com/2010-04-01/Accounts/' + sid + '/Messages.json', {
    method: 'post', payload: { To: to, From: from, Body: text }, muteHttpExceptions: true,
    headers: { Authorization: 'Basic ' + Utilities.base64Encode(sid + ':' + tok) }
  });
  if (r.getResponseCode() >= 300) throw new Error('Twilio ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
}

function smsBrevo_(to, text) {
  var pr = PropertiesService.getScriptProperties();
  var key = pr.getProperty('BREVO_API_KEY'), sender = pr.getProperty('BREVO_SENDER') || 'LeroyMerlin';
  if (!key) throw new Error('Clé API Brevo manquante');
  var r = UrlFetchApp.fetch('https://api.brevo.com/v3/transactionalSMS/sms', {
    method: 'post', contentType: 'application/json', muteHttpExceptions: true,
    headers: { 'api-key': key },
    payload: JSON.stringify({ sender: sender.slice(0, 11), recipient: to.replace('+', ''), content: text, type: 'transactional' })
  });
  if (r.getResponseCode() >= 300) throw new Error('Brevo ' + r.getResponseCode() + ' ' + r.getContentText().slice(0, 200));
}

/* ---------------------------------------------------------------- Lien de téléchargement (SMS) */
function purgeTokens_() {
  var props = PropertiesService.getScriptProperties(), all = props.getProperties(), now = Date.now();
  Object.keys(all).forEach(function (k) {
    if (k.indexOf('dl_') !== 0) return;
    var exp = Number(String(all[k]).split('|')[1] || 0);
    if (exp < now) props.deleteProperty(k);
  });
}

function downloadPage_(token) {
  var ok = /^[0-9a-f]{32}$/.test(String(token)) && !!lookupToken_(token);
  var html = '<!DOCTYPE html><html><head><base target="_top"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>body{font-family:system-ui,sans-serif;text-align:center;padding:40px 20px;color:#222}a{color:#0b627f;font-weight:700}</style></head><body>' +
    (ok
      ? '<h2>' + CONFIG.STORE_NAME + '</h2><p id="m">Préparation du document… / Preparing the document…</p>' +
        '<script>google.script.run.withSuccessHandler(function(b){var u=atob(b),a=new Uint8Array(u.length);for(var i=0;i<u.length;i++)a[i]=u.charCodeAt(i);' +
        'var url=URL.createObjectURL(new Blob([a],{type:"application/pdf"}));document.getElementById("m").innerHTML=\'<a href="\'+url+\'" download="protocole-securite.pdf">Télécharger le PDF / Download the PDF</a>\';location.href=url;})' +
        '.withFailureHandler(function(){document.getElementById("m").textContent="Lien expiré / Link expired";}).getPdfByToken(' + JSON.stringify(token) + ');</script>'
      : '<h2>Lien expiré / Link expired</h2>') +
    '</body></html>';
  return HtmlService.createHtmlOutput(html).setTitle(CONFIG.STORE_NAME).setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function lookupToken_(token) {
  var v = PropertiesService.getScriptProperties().getProperty('dl_' + token);
  if (!v) return null;
  var parts = String(v).split('|');
  if (Number(parts[1]) < Date.now()) return null;
  return parts[0];
}

function getPdfByToken(token) {
  var id = /^[0-9a-f]{32}$/.test(String(token)) ? lookupToken_(token) : null;
  if (!id) throw new Error('expired');
  return Utilities.base64Encode(DriveApp.getFileById(id).getBlob().getBytes());
}

/* ===================================================================
 *  À lancer UNE fois à la main (menu « Exécuter » > setup) : accorde les autorisations
 *  et crée le dossier d'archivage. Le journal affiche l'adresse du dossier.
 * =================================================================== */
function setup() {
  var f = rootFolder_();
  var sh = sheet_();
  Logger.log('Registre Sheets : ' + sh.getParent().getUrl());
  MailApp.getRemainingDailyQuota();
  Logger.log('Dossier d\'archivage : ' + f.getUrl());
  Logger.log('Quota e-mails restant aujourd\'hui : ' + MailApp.getRemainingDailyQuota());
  Logger.log('Adresse de la borne : (URL du déploiement) ?k=' + CONFIG.ACCESS_KEY);
}
