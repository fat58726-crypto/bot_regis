'use strict';
 
const TelegramBot = require('node-telegram-bot-api');
const { google }  = require('googleapis');
const express     = require('express');
const path        = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');
const { randomUUID, randomBytes, createHmac } = require('node:crypto');
const { createWhatsApp, createStorage, equal, isPng } = require('./channels');
const { startTripNotices, noticeForTrip, requestNoticeRetry } = require('./trip-notices');
const { startOperatorReminders } = require('./operator-reminders');
const { adminWhatsApp } = require('./whatsapp-admin');
const { dashboardDevice } = require('./dashboard-device');
const dashboard   = require('./dashboard');
const vale        = require('./vale');
const { importarExcel, detectarTipo, importarRendimientos, fDif, fRend } = require('./importarExcel');
 
const TOKEN       = process.env.BOT_TOKEN;
const WEBHOOK_URL = process.env.WEBHOOK_URL;
const PORT        = process.env.PORT || 3000;
 
const ADMIN_IDS = (process.env.ADMIN_TELEGRAM_IDS || process.env.ADMIN_TELEGRAM_ID || '')
  .split(',')
  .map(s => s.trim().replace(/[^0-9]/g, ''))
  .filter(s => s.length > 0);
 
const SHEET_BOT    = process.env.BOT_SHEET_ID || '1i7uciYXLNuZ-DPxE8H0TAQyuegqVzegE751tUNhi7Qc';
const SHEET_DIESEL = process.env.DIESEL_SHEET_ID || '1tEmPW1BGE7MgMXD5iOsLwq8G46GxKkT8sRuqBkdFUOk';   // Google Sheet con las hojas ECO#NN

// Dashboard semanal: pestaña del Sheet donde se carga el Excel (variables opcionales en Railway)
const DASH_TAB  = process.env.DASHBOARD_TAB  || 'BASE_EXCEL';
const DASH_CRON = process.env.DASHBOARD_CRON || '0 9 * * 6';          // sábados 9:00 am (hora CDMX)
const TELEGRAM_SECRET = process.env.TELEGRAM_WEBHOOK_SECRET;
const pilotOnly = process.env.WHATSAPP_PILOT_ONLY === 'true';
if (!pilotOnly && !/^[A-Za-z0-9_-]{24,256}$/.test(TELEGRAM_SECRET || '')) {
  throw new Error('Configura TELEGRAM_WEBHOOK_SECRET antes del despliegue');
}
if (process.env.NODE_ENV === 'production' && !process.env.BOT_DATA_DIR) {
  throw new Error('Configura BOT_DATA_DIR en el volumen persistente');
}
const panelUrl = () => WEBHOOK_URL ? new URL('/dashboard#semanal', WEBHOOK_URL).href : '';
const deviceKey = process.env.DASHBOARD_DEVICE_KEY;
const users = deviceKey ? {} : JSON.parse(process.env.DASHBOARD_USERS || '{}');
if (deviceKey && (!/^[A-Za-z0-9_-]{43,}$/.test(deviceKey) || !process.env.BOT_DATA_DIR || !WEBHOOK_URL)) {
  throw new Error('Acceso de navegador incompleto');
}
if (!deviceKey && (!users || Array.isArray(users) || Object.entries(users).length === 0 ||
    Object.entries(users).some(([name, password]) => !/^[a-zA-Z0-9_.-]+$/.test(name) || typeof password !== 'string' || password.length < 16))) {
  throw new Error('Configura cuentas individuales en DASHBOARD_USERS');
}
const telegram = new TelegramBot(TOKEN, { webHook: false });
const app = express();
const storage = createStorage(process.env.BOT_DATA_DIR);
const incoming = new AsyncLocalStorage();
const handlers = new Map();
const commands = [];

function on(type, handler) { handlers.set(type, handler); }
function onText(pattern, handler) {
  commands.push([new RegExp(`^(?:${pattern.source})(?=\\s|$)`), handler]);
}
function logDelivery(promise) {
  return promise.catch(error => console.error('No se pudo entregar mensaje:', error.code || error.name));
}

const bot = {
  sendMessage(chat, text, options) {
    const context = incoming.getStore();
    const request = context?.phone && context.chat === String(chat)
      ? whatsapp.sendText(context.phone, text, options)
      : telegram.sendMessage(chat, text, options);
    return logDelivery(request);
  },
  sendPhoto(chat, id, options) {
    const request = id.startsWith('regis_')
      ? storage.readPhoto(id).then(data => telegram.sendPhoto(chat, data, options,
        { filename: isPng(data) ? 'foto.png' : 'foto.jpg', contentType: isPng(data) ? 'image/png' : 'image/jpeg' }))
      : telegram.sendPhoto(chat, id, options);
    return logDelivery(request);
  },
  getFileLink: (...args) => telegram.getFileLink(...args),
  answerCallbackQuery: id => id ? telegram.answerCallbackQuery(id) : Promise.resolve(),
  on: (...args) => telegram.on(...args),
};

async function dispatch(chat, event, data, key, phone) {
  return serializar(String(chat), () => incoming.run({ chat: String(chat), phone }, () =>
    storage.once(key, async () => {
      if (event === 'message' && data.text?.startsWith('/')) {
        const command = commands.find(([pattern]) => pattern.test(data.text));
        if (command) await command[1](data, data.text.match(command[0]));
        return;
      }
      if (event === 'photo' && phone) {
        const id = await storage.savePhoto(key, () => whatsapp.download(data.mediaId));
        data.photo = [{ file_id: id }];
      }
      await handlers.get(event)?.(data);
    })));
}

const whatsapp = createWhatsApp(process.env, async (chat, phone, message) => {
  if (chat === 'whatsapp-admin') {
    return serializar(chat, () => storage.once('whatsapp:' + message.id,
      async () => {
        if (/^panel$/i.test((message.text?.body || '').trim()) && deviceKey) {
          const code = randomBytes(32).toString('base64url');
          await storage.writeState('panel-ticket', {
            signature: createHmac('sha256', deviceKey).update(code).digest('base64url'),
            until: Date.now() + 10 * 60000,
          });
          return whatsapp.sendText(phone, 'Abre este enlace privado en el navegador que quieres usar. Caduca en 10 minutos y sirve una sola vez.\n' + new URL('/dashboard/acceso#' + code, WEBHOOK_URL).href);
        }
        return adminWhatsApp({ phone, message, storage, whatsapp, getOperadores, saveViaje });
      }));
  }
  if (isAdmin(chat) || !(await getOperadores())[chat]) return;
  const msg = { chat: { id: chat } };
  const key = 'whatsapp:' + message.id;
  const choice = message.interactive?.button_reply?.id || message.interactive?.list_reply?.id || message.button?.payload;
  if (choice && choice !== 'regis_menu') {
    if (!/^(cancelar|mis_viajes|confirmar_viaje|elegir_viaje_\d+|iniciar_gastos|gastos_ok|gastos_repetir|iniciar_carga|carga_ok|carga_repetir|op_diesel|dv_hoy|dv_ok|dv_repetir)$/.test(choice)) return;
    return dispatch(chat, 'callback_query', { message: msg, data: choice }, key, phone);
  }
  if (message.type === 'image') {
    msg.mediaId = message.image.id;
    return dispatch(chat, 'photo', msg, key, phone);
  }
  const abrirMenu = choice === 'regis_menu';
  if (!abrirMenu && message.type !== 'text') return;
  msg.text = abrirMenu ? 'menú' : message.text.body;
  if (/^mis viajes$/i.test(msg.text.trim())) return dispatch(chat, 'callback_query', { message: msg, data: 'mis_viajes' }, key, phone);
  if (msg.text.startsWith('/')) return;
  if (/^men[uú]$/i.test(msg.text.trim())) {
    return serializar(chat, () => storage.once(key, async () => {
      const state = await getEstado(chat);
      const resume = {
        gastos: P_GASTOS[state.paso]?.pregunta,
        carga: P_CARGA[state.paso]?.pregunta,
        esperando_remision: 'Envía fotos o números de la remisión y escribe listo para guardarla.',
        gastos_revision: 'Toca Guardar para registrar tus gastos.',
        carga_revision: 'Toca Guardar para registrar la carga.',
      };
      const menu = state.estado === 'gastos_revision' ? MENU_CONFIRM_GASTOS
        : state.estado === 'carga_revision' ? MENU_CONFIRM_CARGA
        : state.estado === 'dv' && state.fase === 'revision' ? MENU_CONFIRM_DV
        : state.estado ? BTN_CANCELAR : MENU_OP;
      if (state.estado === 'dv' && state.fase === 'preguntas') {
        return incoming.run({ chat, phone }, () => avanzarVale(chat, state));
      }
      await whatsapp.sendText(phone, resume[state.estado] ||
        (state.estado === 'dv' ? 'Continúa con tu reporte de diésel.' : '¿Qué necesitas?'), menu);
    }));
  }
  return dispatch(chat, 'message', msg, key, phone);
}, storage);

async function avisarWhatsApp(op, trip) {
  if (!whatsapp.isLinked(op.chatId)) return false;
  try {
    await whatsapp.assignment(op.chatId, trip);
  } catch (error) {
    console.error('Aviso de viaje WhatsApp:', error.code || error.name);
    notificarAdmins('⚠️ Viaje #' + trip.id + ' guardado. No se pudo enviar el aviso de WhatsApp al operador.');
  }
  return true;
}

app.use(express.json({ verify(req, _res, bytes) {
  if (req.path === '/webhooks/whatsapp') req.whatsAppBody = bytes;
} }));
app.get('/', (_req, res) => res.send('🚛 Bot Transportes Regis activo'));
app.get('/health', async (_req, res) => {
  if (pilotOnly) {
    try { await getRows(SHEET_BOT, 'Operadores'); }
    catch (error) {
      console.error('Lectura de operadores en el piloto:', error.code || error.name);
      return res.sendStatus(503);
    }
  }
  res.send('ok');
});
whatsapp.register(app);
app.post('/webhooks/telegram', async (req, res) => {
  if (pilotOnly) return res.sendStatus(404);
  if (!equal(req.get('x-telegram-bot-api-secret-token'), TELEGRAM_SECRET)) return res.sendStatus(403);
  const update = req.body;
  const msg = update.callback_query?.message || update.message;
  if (!msg || msg.chat?.type !== 'private') return res.sendStatus(200);
  const chat = String(msg.chat.id);
  const key = 'telegram:' + update.update_id;
  try {
    if (whatsapp.isLinked(chat) && process.env.WHATSAPP_ONLY === 'true') {
      await serializar(chat, () => storage.once(key, () => bot.sendMessage(chat, 'Usa el chat de WhatsApp de Transportes Regis para continuar.')));
    } else if (update.callback_query) {
      await dispatch(chat, 'callback_query', update.callback_query, key);
    } else {
      await dispatch(chat, msg.photo ? 'photo' : msg.document ? 'document' : 'message', msg, key);
    }
    res.sendStatus(200);
  } catch (error) {
    console.error('Webhook Telegram:', error.code || error.name);
    res.sendStatus(503);
  }
});

const deviceAuthorized = deviceKey && dashboardDevice(app, {
  storage, equal, key: deviceKey, origin: new URL(WEBHOOK_URL).origin,
  enrollment: process.env.DASHBOARD_DEVICE_ENROLLMENT,
  expires: Number(process.env.DASHBOARD_DEVICE_EXPIRES) || 0,
});
app.use(['/dashboard', '/vista-admin.html', '/api/admin'], (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  res.set('Referrer-Policy', 'no-referrer');
  const match = /^Basic ([A-Za-z0-9+/=]+)$/i.exec(req.get('authorization') || '');
  const credentials = match ? Buffer.from(match[1], 'base64').toString('utf8') : '';
  const separator = credentials.indexOf(':');
  const user = credentials.slice(0, separator);
  const password = credentials.slice(separator + 1);
  if (deviceAuthorized && !deviceAuthorized(req)) {
    return req.path === '/' && !req.originalUrl.startsWith('/api/')
      ? res.redirect('/dashboard/acceso') : res.sendStatus(403);
  }
  if (!deviceAuthorized && (separator < 1 || !Object.hasOwn(users, user) || typeof users[user] !== 'string' ||
      users[user].length < 16 || !equal(users[user], password))) {
    return res.set('WWW-Authenticate', 'Basic realm="Transportes Regis", charset="UTF-8"').sendStatus(401);
  }
  if (req.method === 'POST' && (!req.is('application/json') ||
      (req.get('origin') && req.get('origin') !== (WEBHOOK_URL ? new URL(WEBHOOK_URL).origin : undefined)))) return res.sendStatus(403);
  next();
});
app.use(express.static(path.join(__dirname, 'public')));

// ── GOOGLE SHEETS ─────────────────────────────────────────
let _sheets = null;
function getSheets() {
  if (_sheets) return _sheets;
  const creds = JSON.parse(process.env.GOOGLE_CREDENTIALS);
  const auth  = new google.auth.GoogleAuth({ credentials: creds, scopes: ['https://www.googleapis.com/auth/spreadsheets'] });
  _sheets = google.sheets({ version: 'v4', auth });
  return _sheets;
}
 
async function getRows(sheetId, tab) {
  const res = await getSheets().spreadsheets.values.get({ spreadsheetId: sheetId, range: `${tab}!A:Z` });
  return res.data.values || [];
}
 
async function appendRow(sheetId, tab, values) {
  await getSheets().spreadsheets.values.append({
    spreadsheetId: sheetId, range: `${tab}!A1`,
    valueInputOption: 'RAW', resource: { values: [values] }
  });
}
 
async function updateCell(sheetId, range, value) {
  await getSheets().spreadsheets.values.update({
    spreadsheetId: sheetId, range,
    valueInputOption: 'RAW', resource: { values: [[value]] }
  });
}
 
async function updateRow(sheetId, range, values, valueInputOption = 'RAW') {
  await getSheets().spreadsheets.values.update({
    spreadsheetId: sheetId, range,
    valueInputOption, resource: { values: [values] }
  });
}
 
// ── ESTADO PERSISTENTE EN SHEETS ─────────────────────────
async function getEstado(chatId) {
  try {
    const rows = await getRows(SHEET_BOT, 'Estado');
    const row  = rows.find(r => r[0] === String(chatId));
    if (!row || !row[1]) return { estado: null };
    return JSON.parse(row[1]);
  } catch (e) { throw new Error('No se pudo leer el borrador', { cause: e }); }
}
 
async function setEstado(chatId, obj) {
  try {
    const rows   = await getRows(SHEET_BOT, 'Estado');
    const rowIdx = rows.findIndex(r => r[0] === String(chatId));
    const json   = JSON.stringify(obj);
    if (rowIdx >= 0) {
      await updateRow(SHEET_BOT, `Estado!A${rowIdx + 1}:B${rowIdx + 1}`, [String(chatId), json]);
    } else {
      if (rows.length === 0) await appendRow(SHEET_BOT, 'Estado', ['chatId', 'estado_json']);
      await appendRow(SHEET_BOT, 'Estado', [String(chatId), json]);
    }
  } catch (e) { throw new Error('No se pudo guardar el borrador', { cause: e }); }
}
 
async function clearEstado(chatId) {
  await setEstado(chatId, { estado: null });
}
 
// ── HELPERS ───────────────────────────────────────────────
function isAdmin(chatId)   { return ADMIN_IDS.includes(String(chatId)); }
function esNumero(t)       { return /^\d+(\.\d+)?$/.test(String(t).trim()); }
function toNum(v)          { return parseFloat(v) || 0; }
 
let sendingReceipts = false;
async function flushReceipts() {
  if (!whatsapp.receiptEnabled || sendingReceipts) return;
  sendingReceipts = true;
  try {
    await serializar('admin-receipts', async () => {
      const queue = await storage.readState('admin-receipts') || [];
      for (const item of queue) {
        const phone = item.phone || whatsapp.adminPhone;
        if (!whatsapp.receiptPhones.includes(phone) || !await whatsapp.receiptWindow(phone)) continue;
        try {
        for (const part of item.parts) {
          if (part.id) {
            const state = await storage.readState('delivery-' + part.id);
            if (['read', 'delivered'].includes(state?.status)) part.done = true;
            if (state?.status !== 'failed') continue;
          }
          if (part.done) continue;
          const id = part.photo ? await whatsapp.receiptImage(phone, await descargarFoto(part.photo), part.title)
            : await whatsapp.sendText(phone, part.text);
          if (!id) throw new Error('Meta no confirmó el envío');
          part.id = id;
          await storage.writeState('admin-receipts', queue);
        }
        } catch (error) { console.error('Remisión pendiente de entrega:', error.code || error.name); }
      }
      if (queue.length) await storage.writeState('admin-receipts', queue.filter(item => !item.parts.every(part => part.done)));
    });
  } catch (error) { console.error('Envío de remisión WhatsApp:', error.code || error.name); }
  finally { sendingReceipts = false; }
}

function notificarAdmins(msg, opts = {}) {
  ADMIN_IDS.forEach(id => bot.sendMessage(id, msg, opts).catch(e => console.error('Admin notify error:', e.message)));
}
 
function notificarAdminsFoto(fileId, caption) {
  ADMIN_IDS.forEach(id => bot.sendPhoto(id, fileId, { caption }).catch(e => console.error('Error foto admin:', e.message)));
}
 
// ── MENÚS ─────────────────────────────────────────────────
const MENU_OP = { reply_markup: { inline_keyboard: [
  [{ text: 'Mis viajes', callback_data: 'mis_viajes' }],
  [{ text: '✅ Confirmar mi viaje',  callback_data: 'confirmar_viaje' }],
  [{ text: '💰 Reportar mis gastos', callback_data: 'iniciar_gastos'  }],
  [{ text: '📦 Registrar carga',     callback_data: 'iniciar_carga'   }],
  [{ text: '⛽ Reportar diésel',     callback_data: 'op_diesel'       }],
]}};
 
const MENU_ADMIN = { reply_markup: { inline_keyboard: [
  [{ text: '📋 Ver viajes',       callback_data: 'ver_viajes'     }, { text: '➕ Nuevos viajes', callback_data: 'nuevos_viajes' }],
  [{ text: '👥 Operadores',       callback_data: 'ver_operadores' }, { text: '⛽ Diésel',        callback_data: 'iniciar_diesel' }],
  [{ text: '📊 Resumen',          callback_data: 'ver_resumen'    }, { text: '📈 Gasto semanal', callback_data: 'ver_semanal' }],
]}};
 
const BTN_CANCELAR         = { reply_markup: { inline_keyboard: [[{ text: '❌ Cancelar', callback_data: 'cancelar' }]] }};
const MENU_CONFIRM_GASTOS  = { reply_markup: { inline_keyboard: [[{ text: '✅ Guardar', callback_data: 'gastos_ok' }, { text: '🔄 Repetir', callback_data: 'gastos_repetir' }]] }};
const MENU_CONFIRM_CARGA   = { reply_markup: { inline_keyboard: [[{ text: '✅ Guardar', callback_data: 'carga_ok'  }, { text: '🔄 Repetir', callback_data: 'carga_repetir'  }]] }};
 
// ── PREGUNTAS ─────────────────────────────────────────────
const P_GASTOS = [
  { campo: 'fecha_viaje', pregunta: '📅 ¿Fecha del viaje?\nEjemplo: 20/Abr' },
  { campo: 'destino',     pregunta: '📍 ¿Origen y destino?\nEjemplo: Irapuato - Guadalajara' },
  { campo: 'cliente',     pregunta: '🏭 ¿Cliente?' },
  { campo: 'dias',        pregunta: '📅 ¿Cuántos días duró el viaje?' },
  { campo: 'anticipo',    pregunta: '💵 ¿Cuánto de anticipo te dieron?' },
  { campo: 'comida',      pregunta: '🍽️ ¿Cuánto en comidas? (0 si nada)' },
  { campo: 'aguas',       pregunta: '💧 ¿Cuánto en aguas? (0 si nada)' },
  { campo: 'casetas',     pregunta: '🛣️ ¿Cuánto en casetas? (0 si nada)' },
  { campo: 'pension',     pregunta: '🅿️ ¿Cuánto de pensión? (0 si nada)' },
  { campo: 'federales',   pregunta: '👮 ¿Cuánto de federales? (0 si nada)' },
  { campo: 'otros',       pregunta: '📦 ¿Otro gasto? (0 si nada)' },
  { campo: 'desc_otros',  pregunta: '📝 ¿En qué lo gastaron? (escribe "ninguno" si no aplica)' },
];
 
const P_CARGA = [
  { campo: 'fecha_carga', pregunta: '📅 ¿Fecha de la carga?\nEjemplo: 20/Abr' },
  { campo: 'lugar',       pregunta: '📍 ¿En dónde cargas?' },
  { campo: 'comida',      pregunta: '🍽️ ¿Cuánto en comidas? (0 si nada)' },
  { campo: 'aguas',       pregunta: '💧 ¿Cuánto en aguas? (0 si nada)' },
];
 
const P_DIESEL = [
  { campo: 'operador', pregunta: '👤 ¿Qué operador?' },
  { campo: 'tracto',   pregunta: '🚛 ¿Número de tracto?' },
  { campo: 'km_nuevo', pregunta: '📏 Kilometraje actual' },
  { campo: 'km_ant',   pregunta: '📏 Kilometraje anterior' },
  { campo: 'litros',   pregunta: '⛽ ¿Cuántos litros?' },
  { campo: 'vale',     pregunta: '🔢 ¿Número de vale?' },
];
 
// Diésel con foto del vale (operadores y admins)
const BTN_HOY = { reply_markup: { inline_keyboard: [
  [{ text: '📅 Hoy', callback_data: 'dv_hoy' }],
  [{ text: '❌ Cancelar', callback_data: 'cancelar' }],
]}};
const MENU_CONFIRM_DV = { reply_markup: { inline_keyboard: [[{ text: '✅ Guardar', callback_data: 'dv_ok' }, { text: '🔄 Repetir', callback_data: 'dv_repetir' }]] }};

// Evita que varias fotos (álbum) o mensajes del mismo chat se pisen al guardar el estado
const _colas = new Map();
function serializar(chatId, fn) {
  const prev = _colas.get(chatId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  _colas.set(chatId, next);
  next.finally(() => { if (_colas.get(chatId) === next) _colas.delete(chatId); }).catch(() => {});
  return next;
}

const NUMERICOS = ['anticipo','comida','aguas','casetas','pension','federales','otros','dias','km_nuevo','km_ant','litros'];
 
const P_VIAJE = [
  { campo: 'fecha',   pregunta: '📅 ¿Fecha del viaje?\nEjemplo: 20/Abr' },
  { campo: 'cliente', pregunta: '🏭 ¿Cliente?' },
  { campo: 'destino', pregunta: '📍 ¿Destino?' },
  { campo: 'hora',    pregunta: '🕐 ¿Hora de salida?\nEjemplo: 8:00am (o escribe "Sin cita")' },
];
 
// ── OPERADORES ────────────────────────────────────────────
async function getOperadores() {
  const rows = await getRows(SHEET_BOT, 'Operadores');
  const ops  = {};
  rows.forEach(r => { if (r[0] && r[0] !== 'chatId') ops[r[0]] = { chatId: r[0], nombre: r[1], tracto: r[2] }; });
  return ops;
}
 
async function saveOperador(chatId, nombre, tracto) {
  const rows = await getRows(SHEET_BOT, 'Operadores');
  if (rows.length === 0) await appendRow(SHEET_BOT, 'Operadores', ['chatId','nombre','tracto']);
  const idx = rows.findIndex(r => r[0] === String(chatId));
  if (idx >= 0) {
    await updateRow(SHEET_BOT, `Operadores!A${idx+1}:C${idx+1}`, [String(chatId), nombre, tracto]);
  } else {
    await appendRow(SHEET_BOT, 'Operadores', [String(chatId), nombre, tracto]);
  }
}
 
// ── VIAJES ────────────────────────────────────────────────
async function getViajes() {
  const rows = await getRows(SHEET_BOT, 'Viajes');
  return rows
    .filter(r => r[0] && r[0] !== 'idx')
    .map(r => ({ idx: r[0], fecha: r[1], cliente: r[2], destino: r[3], hora: r[4], operador: r[5]||'', confirmado: r[6]||'', folio: r[7]||'', cancelado: r[8] === 'cancelado' }));
}
 
function saveViaje(v) {
  return serializar('viajes:numeracion', () => guardarViaje(v));
}

async function guardarViaje(v) {
  const rows = await getRows(SHEET_BOT, 'Viajes');
  if (rows.length === 0) await appendRow(SHEET_BOT, 'Viajes', ['idx','fecha','cliente','destino','hora','operador','confirmado']);
  const anterior = v.folio && rows.find(row => row[7] === v.folio);
  if (anterior) return Number(anterior[0]);
  const idx = rows.reduce((max, row) => Math.max(max, Number(row[0]) || 0), 0) + 1;
  await appendConFolio(SHEET_BOT, 'Viajes', 7, v.folio || randomUUID(), [idx, v.fecha, v.cliente, v.destino, v.hora, v.operador||'', '']);
  return idx;
}
 
async function getViajeRowIdx(idx) {
  const rows = await getRows(SHEET_BOT, 'Viajes');
  return rows.findIndex(r => String(r[0]) === String(idx));
}
 
async function borrarViaje(idx) {
  const sheets = getSheets();
  const rows   = await getRows(SHEET_BOT, 'Viajes');
  const rowIdx = rows.findIndex(r => String(r[0]) === String(idx));
  if (rowIdx < 0) return false;
  const meta  = await sheets.spreadsheets.get({ spreadsheetId: SHEET_BOT });
  const sheet = meta.data.sheets.find(s => s.properties.title === 'Viajes');
  if (!sheet) return false;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: SHEET_BOT,
    resource: { requests: [{ deleteDimension: { range: { sheetId: sheet.properties.sheetId, dimension: 'ROWS', startIndex: rowIdx, endIndex: rowIdx + 1 } } }] }
  });
  return true;
}
 
async function resetViajesConfirmados() {
  const sheets  = getSheets();
  const rows    = await getRows(SHEET_BOT, 'Viajes');
  const meta    = await sheets.spreadsheets.get({ spreadsheetId: SHEET_BOT });
  const sheet   = meta.data.sheets.find(s => s.properties.title === 'Viajes');
  if (!sheet) return 0;
  const toDelete = [];
  for (let i = rows.length - 1; i >= 0; i--) {
    if (rows[i][6] && rows[i][6].toLowerCase() === 'si') toDelete.push(i);
  }
  if (toDelete.length === 0) return 0;
  for (const rowIdx of toDelete) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_BOT,
      resource: { requests: [{ deleteDimension: { range: { sheetId: sheet.properties.sheetId, dimension: 'ROWS', startIndex: rowIdx, endIndex: rowIdx + 1 } } }] }
    });
  }
  return toDelete.length;
}
 
async function folioBorrador(chatId, state) {
  if (state.folio) return state.folio;
  const folio = randomUUID();
  await setEstado(chatId, { ...state, folio });
  return folio;
}

async function appendConFolio(sheet, tab, col, folio, values, extra = []) {
  if (values.length !== col) throw new Error('Columna de folio incorrecta');
  const rows = await getRows(sheet, tab);
  if (rows.some(row => row[col] === folio)) return;
  if (rows[0]?.[col] !== 'Folio') {
    const letter = String.fromCharCode(65 + col);
    await updateCell(sheet, tab + '!' + letter + '1', 'Folio');
  }
  await appendRow(sheet, tab, [...values, folio, ...extra]);
}

async function guardarRemision(op, viaje, archivos) {
  const rows = await getRows(SHEET_BOT, 'Remisiones');
  if (rows.length === 0) {
    await appendRow(SHEET_BOT, 'Remisiones', ['Fecha','Operador','Tracto','Cliente','Destino','Fecha Viaje','Datos Remision','Tiene Fotos','Fotos','Folio']);
  } else if (rows[0][8] !== 'Fotos') {
    await updateCell(SHEET_BOT, 'Remisiones!I1', 'Fotos');
  }
  if (rows[0]?.[10] !== 'Viaje') await updateCell(SHEET_BOT, 'Remisiones!K1', 'Viaje');
  if (rows[0]?.[11] !== 'FolioViaje') await updateCell(SHEET_BOT, 'Remisiones!L1', 'FolioViaje');
  const fotos = archivos.filter(a => a.tipo === 'foto').map(a => a.fileId);
  const texto = archivos.filter(a => a.tipo === 'texto').map(a => a.texto).join(' | ');
  const folio = 'viaje-' + (viaje.folio || [viaje.idx, viaje.fecha, op.chatId, viaje.cliente, viaje.destino].join(':'));
  await appendConFolio(SHEET_BOT, 'Remisiones', 9, folio, [
    hoyISO(), op.nombre, op.tracto, viaje.cliente || '', viaje.destino || '',
    viaje.fecha || '', texto || '(solo fotos)', fotos.length ? 'Sí' : 'No', fotos.join('|'),
  ], [String(viaje.idx), viaje.folio || '']);
  return folio;
}

 
function resumenGastos(d, anticipo, total, diferencia) {
  return `📋 *Revisa tus gastos:*\n\n` +
    `📅 Fecha:      ${d.fecha_viaje}\n📍 Destino:    ${d.destino}\n🏭 Cliente:    ${d.cliente}\n📅 Días:       ${d.dias}\n\n` +
    `💵 Anticipo:   $${anticipo.toFixed(2)}\n🍽️ Comidas:    $${toNum(d.comida).toFixed(2)}\n` +
    `💧 Aguas:      $${toNum(d.aguas).toFixed(2)}\n🛣️ Casetas:    $${toNum(d.casetas).toFixed(2)}\n` +
    `🅿️ Pensión:    $${toNum(d.pension).toFixed(2)}\n👮 Federales:  $${toNum(d.federales).toFixed(2)}\n` +
    `📦 Otros:      $${toNum(d.otros).toFixed(2)}\n📝 Desc otros: ${d.desc_otros}\n\n` +
    `💰 *Total:     $${total.toFixed(2)}*\n${diferencia >= 0 ? '✅' : '🔴'} *Diferencia:  $${diferencia.toFixed(2)}*\n\n¿Todo correcto?`;
}
 
// ═══════════════════════════════════════════════════════════
//   COMANDOS
// ═══════════════════════════════════════════════════════════
 
onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id;
  await clearEstado(chatId);
  if (isAdmin(chatId)) return bot.sendMessage(chatId, `👋 *Bienvenido Admin!*\n\n¿Qué quieres hacer?`, { parse_mode:'Markdown', ...MENU_ADMIN });
  const ops = await getOperadores();
  const op  = ops[String(chatId)];
  if (op) {
    bot.sendMessage(chatId, `👋 Hola *${op.nombre}* 🚛\n\n¿Qué necesitas?`, { parse_mode:'Markdown', ...MENU_OP });
  } else {
    bot.sendMessage(chatId, `👋 Bienvenido al Bot de Transportes Regis 🚛\n\nRegístrate con:\n/registrar NOMBRE TRACTO\n\nEjemplo:\n/registrar Rafael 9`);
  }
});
 
onText(/\/reset/, async (msg) => {
  const chatId = msg.chat.id;
  await clearEstado(chatId);
  if (isAdmin(chatId)) return bot.sendMessage(chatId, '🔄 Reiniciado.', MENU_ADMIN);
  const ops = await getOperadores();
  const op  = ops[String(chatId)];
  bot.sendMessage(chatId, '🔄 Listo.', op ? { parse_mode:'Markdown', ...MENU_OP } : {});
});
 
onText(/\/miadmin/, (msg) => {
  const chatId = msg.chat.id;
  bot.sendMessage(chatId, `🔎 Tu ID: \`${chatId}\`\nAdmin: *${isAdmin(chatId)?'SÍ ✅':'NO ❌'}*`, { parse_mode:'Markdown' });
});
 
onText(/\/registrar (.+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (isAdmin(chatId)) return bot.sendMessage(chatId, '⚠️ Eres admin, no necesitas registrarte.', MENU_ADMIN);
  const parts = match[1].trim().split(' ');
  if (parts.length < 2) return bot.sendMessage(chatId, '❌ Ejemplo:\n/registrar Rafael 9');
  try {
    await saveOperador(chatId, parts[0], parts[1]);
    bot.sendMessage(chatId, `✅ Registrado como *${parts[0]}* — Tracto #${parts[1]}`, { parse_mode:'Markdown', ...MENU_OP });
    notificarAdmins(`🚛 Nuevo operador: *${parts[0]}* — Tracto #${parts[1]}`, { parse_mode:'Markdown' });
  } catch(e) { bot.sendMessage(chatId, '❌ Error al registrar. Intenta de nuevo.'); }
});
 
onText(/\/asignar (\d+) (.+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  const idx    = match[1];
  const nombre = match[2].trim();
  try {
    const rowIdx = await getViajeRowIdx(idx);
    if (rowIdx < 0) return bot.sendMessage(chatId, `❌ No existe el viaje #${idx}`);
    await updateCell(SHEET_BOT, `Viajes!F${rowIdx+1}`, nombre);
    const rows  = await getRows(SHEET_BOT, 'Viajes');
    const viaje = rows[rowIdx];
    const ops   = await getOperadores();
    const op    = Object.values(ops).find(o => o.nombre.toLowerCase() === nombre.toLowerCase());
    bot.sendMessage(chatId, `✅ Viaje #${idx} asignado a *${nombre}*`, { parse_mode:'Markdown', ...MENU_ADMIN });
    notificarAdmins(`📋 Viaje #${idx} asignado a *${nombre}*\n📍 ${viaje[3]} | 📅 ${viaje[1]}`, { parse_mode:'Markdown' });
    if (op && !(await avisarWhatsApp(op, { id: idx, destination: viaje[3], date: viaje[1], time: viaje[4] || 'Por confirmar', client: viaje[2] }))) {
      bot.sendMessage(op.chatId,
        `🚛 *¡Tienes un nuevo viaje!*\n\n📍 *Destino:* ${viaje[3]}\n📅 *Fecha:* ${viaje[1]}\n🕐 *Hora:* ${viaje[4]||'Por confirmar'}\n🏭 *Cliente:* ${viaje[2]}\n\n¿Puedes confirmarlo?`,
        { parse_mode:'Markdown', ...MENU_OP });
    }
  } catch(e) {
    console.error('Error /asignar:', e.message);
    bot.sendMessage(chatId, '❌ Error al asignar. Intenta de nuevo.');
  }
});
 
onText(/\/borrar (\d+)/, async (msg, match) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  try {
    const viajes = await getViajes();
    const viaje  = viajes.find(v => v.idx === match[1]);
    if (!viaje) return bot.sendMessage(chatId, `❌ No existe el viaje #${match[1]}`);
    const ok = await borrarViaje(match[1]);
    if (ok) bot.sendMessage(chatId, `🗑️ Viaje #${match[1]} eliminado\n📍 ${viaje.destino} | ${viaje.fecha}`, { parse_mode:'Markdown', ...MENU_ADMIN });
    else    bot.sendMessage(chatId, '❌ No se pudo borrar.');
  } catch(e) { bot.sendMessage(chatId, '❌ Error al borrar.'); }
});
 
onText(/\/resetviajes/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  try {
    const n = await resetViajesConfirmados();
    if (n === 0) {
      bot.sendMessage(chatId, '✅ No había viajes confirmados que limpiar.', MENU_ADMIN);
    } else {
      bot.sendMessage(chatId, `🗑️ *Reset completado*\n\nSe eliminaron *${n}* viaje(s) confirmado(s).\nLos viajes pendientes se conservaron.`, { parse_mode:'Markdown', ...MENU_ADMIN });
    }
  } catch(e) {
    console.error('Error /resetviajes:', e.message);
    bot.sendMessage(chatId, '❌ Error al resetear viajes.');
  }
});
 
// ═══════════════════════════════════════════════════════════
//   CALLBACKS
// ═══════════════════════════════════════════════════════════
on('callback_query', async (query) => {
  const chatId = query.message.chat.id;
  const data   = query.data;
  bot.answerCallbackQuery(query.id).catch(()=>{});
 
  try {
    if (incoming.getStore()?.phone && /^(confirmar_viaje|elegir_viaje_|iniciar_gastos|iniciar_carga|op_diesel)/.test(data)) {
      const state = await getEstado(chatId);
      if (state.estado) return bot.sendMessage(chatId, 'Tienes un reporte en curso. Escribe menú para retomarlo o toca Cancelar.', BTN_CANCELAR);
    }
    if (data === 'cancelar') {
      await clearEstado(chatId);
      return isAdmin(chatId)
        ? bot.sendMessage(chatId, '↩️ Cancelado.', MENU_ADMIN)
        : bot.sendMessage(chatId, '↩️ Cancelado.', MENU_OP);
    }
 
    if (data === 'mis_viajes') {
      const op = (await getOperadores())[String(chatId)];
      if (!op) return bot.sendMessage(chatId, 'No encontré tu ficha de operador.');
      const trips = (await getViajes()).filter(v => !v.cancelado &&
        v.operador.trim().toLowerCase() === op.nombre.trim().toLowerCase()).reverse();
      const pending = trips.filter(v => v.confirmado !== 'si');
      const recent = trips.filter(v => v.confirmado === 'si').slice(0, 5);
      const line = v => '#' + v.idx + ' · ' + v.destino + ' · ' + v.fecha + ' ' + (v.hora || '');
      const summary = ['Mis viajes', '', 'Pendientes (' + pending.length + ')',
        ...pending.slice(0, 8).map(line), '', 'Últimos confirmados', ...recent.map(line)].join('\n');
      return bot.sendMessage(chatId, trips.length ? summary : 'Todavía no tienes viajes asignados.', MENU_OP);
    }

    if (data === 'confirmar_viaje') {
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      if (!op) return bot.sendMessage(chatId, '❌ No estás registrado.\nUsa /registrar NOMBRE TRACTO');
      const viajes     = await getViajes();
      const misViajes  = viajes.filter(v =>
        v.operador.toLowerCase().trim() === op.nombre.toLowerCase().trim() &&
        v.confirmado !== 'si' && !v.cancelado
      );
      if (misViajes.length === 0) return bot.sendMessage(chatId, '📋 No tienes viajes pendientes.\n\n¿Qué más necesitas?', MENU_OP);
 
      if (misViajes.length === 1) {
        const miViaje = misViajes[0];
        const rowIdx  = await getViajeRowIdx(miViaje.idx);
        if (rowIdx < 0) throw new Error('Viaje no encontrado');
        await setEstado(chatId, { estado: 'esperando_remision', viaje: miViaje, operador: op, archivos: [] });
        await updateCell(SHEET_BOT, `Viajes!G${rowIdx+1}`, 'si');
        notificarAdmins(`✅ *${op.nombre}* confirmó su viaje\n📍 ${miViaje.destino} — ${miViaje.fecha}\n🏭 ${miViaje.cliente}`, { parse_mode:'Markdown' });
        bot.sendMessage(chatId,
          `✅ ¡Viaje confirmado!\n\n📍 *${miViaje.destino}*\n📅 ${miViaje.fecha}\n\n📋 Ahora envíame tu *remisión y caja* (fotos o números).\nCuando termines escribe *listo*`,
          { parse_mode:'Markdown' });
        return;
      }
 
      const botones = misViajes.map(v => ([{
        text: `📍 ${v.destino} — ${v.fecha} (${v.cliente})`,
        callback_data: `elegir_viaje_${v.idx}`
      }]));
      botones.push([{ text: '❌ Cancelar', callback_data: 'cancelar' }]);
      bot.sendMessage(chatId,
        `🚛 Tienes *${misViajes.length}* viajes pendientes.\n¿Cuál quieres confirmar?`,
        { parse_mode:'Markdown', reply_markup: { inline_keyboard: botones } });
      return;
    }
 
    if (data.startsWith('elegir_viaje_')) {
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      if (!op) return bot.sendMessage(chatId, '❌ No estás registrado.');
      const idxElegido = data.replace('elegir_viaje_', '');
      const viajes     = await getViajes();
      const miViaje    = viajes.find(v => String(v.idx) === idxElegido &&
        v.confirmado !== 'si' && !v.cancelado && v.operador.trim().toLowerCase() === op.nombre.trim().toLowerCase());
      if (!miViaje) return bot.sendMessage(chatId, '❌ No se encontró ese viaje.', MENU_OP);
      const rowIdx = await getViajeRowIdx(miViaje.idx);
      if (rowIdx < 0) throw new Error('Viaje no encontrado');
      await setEstado(chatId, { estado: 'esperando_remision', viaje: miViaje, operador: op, archivos: [] });
      await updateCell(SHEET_BOT, `Viajes!G${rowIdx+1}`, 'si');
      notificarAdmins(`✅ *${op.nombre}* confirmó su viaje\n📍 ${miViaje.destino} — ${miViaje.fecha}\n🏭 ${miViaje.cliente}`, { parse_mode:'Markdown' });
      bot.sendMessage(chatId,
        `✅ ¡Viaje confirmado!\n\n📍 *${miViaje.destino}*\n📅 ${miViaje.fecha}\n\n📋 Ahora envíame tu *remisión y caja* (fotos o números).\nCuando termines escribe *listo*`,
        { parse_mode:'Markdown' });
      return;
    }
 
    if (data === 'iniciar_gastos') {
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      if (!op) return bot.sendMessage(chatId, '❌ No estás registrado.\nUsa /registrar NOMBRE TRACTO');
      await setEstado(chatId, { estado: 'gastos', paso: 0, datos: {} });
      bot.sendMessage(chatId, `💰 *Reporte de Gastos*\n\n${P_GASTOS[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'iniciar_carga') {
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      if (!op) return bot.sendMessage(chatId, '❌ No estás registrado.\nUsa /registrar NOMBRE TRACTO');
      await setEstado(chatId, { estado: 'carga', paso: 0, datos: {} });
      bot.sendMessage(chatId, `📦 *Registrar Carga*\n\n${P_CARGA[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'gastos_ok') {
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'gastos_revision') return;
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      const d   = st.datos;
      const total      = ['comida','aguas','casetas','pension','federales','otros'].reduce((s,k) => s+toNum(d[k]), 0);
      const anticipo   = toNum(d.anticipo);
      const diferencia = anticipo - total;
      const folio = await folioBorrador(chatId, st);
      const rows = await getRows(SHEET_BOT, 'Gastos');
      if (rows.length === 0) await appendRow(SHEET_BOT, 'Gastos', ['Fecha','Operador','Tracto','Cliente','Destino','Días','Anticipo','Comida','Aguas','Casetas','Pensión','Federales','Otros','Descripción Otros','Total','Diferencia']);
      await appendConFolio(SHEET_BOT, 'Gastos', 16, folio, [d.fecha_viaje, op.nombre, op.tracto, d.cliente, d.destino, d.dias, anticipo, toNum(d.comida), toNum(d.aguas), toNum(d.casetas), toNum(d.pension), toNum(d.federales), toNum(d.otros), d.desc_otros, total, diferencia]);
      await clearEstado(chatId);
      bot.sendMessage(chatId, `✅ Gastos guardados.\nFolio: ${folio}\nDestino: ${d.destino}\nAnticipo: ${mxn(anticipo)}\nTotal: ${mxn(total)}\nDiferencia: ${mxn(diferencia)}`, MENU_OP);
      notificarAdmins(`💰 *Gastos de ${op.nombre}*\n📅 ${d.fecha_viaje} | 📍 ${d.destino} | 🏭 ${d.cliente} | ${d.dias} día(s)\nAnticipo: $${anticipo} | Total: $${total.toFixed(2)}\n${diferencia>=0?'✅':'🔴'} Diferencia: $${diferencia.toFixed(2)}\n📝 Otros: ${d.desc_otros}`, { parse_mode:'Markdown' });
      if (diferencia < 0) notificarAdmins(`⚠️ *ALERTA* ${op.nombre} gastó $${Math.abs(diferencia).toFixed(2)} más del anticipo.`, { parse_mode:'Markdown' });
      return;
    }
 
    if (data === 'gastos_repetir') {
      await setEstado(chatId, { estado: 'gastos', paso: 0, datos: {} });
      bot.sendMessage(chatId, `🔄 De nuevo.\n\n${P_GASTOS[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'carga_ok') {
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'carga_revision') return;
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      const d   = st.datos;
      const folio = await folioBorrador(chatId, st);
      const total = toNum(d.comida) + toNum(d.aguas);
      const rowsCarga = await getRows(SHEET_BOT, 'Cargas');
      if (rowsCarga.length === 0) await appendRow(SHEET_BOT, 'Cargas', ['Fecha','Operador','Tracto','Lugar','Comida','Aguas']);
      await appendConFolio(SHEET_BOT, 'Cargas', 6, folio, [d.fecha_carga, op.nombre, op.tracto, d.lugar, toNum(d.comida), toNum(d.aguas)]);
      await clearEstado(chatId);
      bot.sendMessage(chatId, `✅ Carga registrada.\nFolio: ${folio}\nLugar: ${d.lugar}\nTotal: ${mxn(total)}`, MENU_OP);
      notificarAdmins(`📦 *Carga de ${op.nombre}*\n📅 ${d.fecha_carga} | 📍 ${d.lugar}\n🍽️ $${toNum(d.comida).toFixed(2)} | 💧 $${toNum(d.aguas).toFixed(2)} | Total: $${total.toFixed(2)}`, { parse_mode:'Markdown' });
      return;
    }
 
    if (data === 'carga_repetir') {
      await setEstado(chatId, { estado: 'carga', paso: 0, datos: {} });
      bot.sendMessage(chatId, `🔄 De nuevo.\n\n${P_CARGA[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'ver_viajes') {
      if (!isAdmin(chatId)) return;
      const viajes = await getViajes();
      if (viajes.length === 0) return bot.sendMessage(chatId, '❌ No hay viajes.', MENU_ADMIN);
      let lista = `📋 *Viajes:*\n\n`;
      viajes.forEach(v => {
        lista += `${v.confirmado==='si'?'✅':'⏳'} *${v.idx}.* ${v.fecha} | ${v.cliente} | ${v.destino}${v.operador?' | '+v.operador:''}\n`;
      });
      lista += `\n/asignar NUMERO NOMBRE\n/borrar NUMERO`;
      bot.sendMessage(chatId, lista, { parse_mode:'Markdown', ...MENU_ADMIN });
      return;
    }
 
    if (data === 'nuevos_viajes') {
      if (!isAdmin(chatId)) return;
      await setEstado(chatId, { estado: 'nuevo_viaje', paso: 0, datos: {} });
      bot.sendMessage(chatId, `📋 *Agregar viaje*\n\n${P_VIAJE[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'viaje_guardar') {
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'nuevo_viaje_revision') return;
      const d = st.datos;
      const folio = await folioBorrador(chatId, st);
      const idx = await saveViaje({ fecha: d.fecha, cliente: d.cliente, destino: d.destino, hora: d.hora, folio });
      await clearEstado(chatId);
      bot.sendMessage(chatId,
        `✅ *Viaje #${idx} guardado*\n\n📅 ${d.fecha} | 🏭 ${d.cliente}\n📍 ${d.destino} | 🕐 ${d.hora}\n\n¿Agregar otro? Usa el botón ➕ Nuevos viajes`,
        { parse_mode:'Markdown', ...MENU_ADMIN });
      return;
    }
 
    if (data === 'viaje_repetir') {
      await setEstado(chatId, { estado: 'nuevo_viaje', paso: 0, datos: {} });
      bot.sendMessage(chatId, `🔄 De nuevo.\n\n${P_VIAJE[0].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      return;
    }
 
    if (data === 'ver_operadores') {
      if (!isAdmin(chatId)) return;
      const ops = await getOperadores();
      if (!Object.keys(ops).length) return bot.sendMessage(chatId, '❌ No hay operadores.', MENU_ADMIN);
      let lista = `👥 *Operadores:*\n\n`;
      Object.values(ops).forEach(o => { lista += `🚛 *${o.nombre}* — Tracto #${o.tracto}\n`; });
      bot.sendMessage(chatId, lista, { parse_mode:'Markdown', ...MENU_ADMIN });
      return;
    }
 
    if (data === 'iniciar_diesel') {
      if (!isAdmin(chatId)) return;
      await iniciarVale(chatId);
      return;
    }
 
    if (data === 'op_diesel' || data === 'dv_repetir') {
      await iniciarVale(chatId);
      return;
    }

    if (data === 'dv_hoy') {
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'dv' || st.preg !== 'fecha') return;
      st.datos.fecha = hoyISO();
      await avanzarVale(chatId, st);
      return;
    }

    if (data.startsWith('dv_op_')) {
      if (!isAdmin(chatId)) return;
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'dv' || st.preg !== 'operador') return;
      const op = (await getOperadores())[data.replace('dv_op_', '')];
      if (!op) return bot.sendMessage(chatId, '❌ No encontré a ese operador.');
      st.datos.operador = op.nombre; st.datos.tracto = op.tracto;
      await avanzarVale(chatId, st);
      return;
    }

    if (data === 'dv_ok') {
      const st = await getEstado(chatId);
      if (!st || st.estado !== 'dv' || st.fase !== 'revision') return;
      const d = st.datos;
      const folio = await folioBorrador(chatId, st);
      const menu = isAdmin(chatId) ? MENU_ADMIN : MENU_OP;
      let r;
      try {
        r = await registrarDiesel({ fechaISO: d.fecha, vale: d.folio, operador: d.operador, tracto: d.tracto,
          km_nuevo: d.km_nuevo, km_ant: d.km_ant, litros: d.litros, foto: d.fotos.join('|'), folio });
      } catch (e) {
        console.error('❌ ERROR guardando diésel:', e.message);
        return bot.sendMessage(chatId, '⚠️ No pude completar el registro. Toca Guardar para reintentar.', MENU_CONFIRM_DV);
      }
      await clearEstado(chatId);
      if (r.duplicado) return bot.sendMessage(chatId, 'Ese número de vale ya está registrado.', menu);
      bot.sendMessage(chatId,
        `⛽ *Carga de diésel registrada* ✅\n\nVale #${d.folio}\nFolio: ${folio}\nLitros: ${d.litros}\nKM recorridos: ${r.difKM || '—'}\nRendimiento: ${r.rend} km/lt`,
        { parse_mode:'Markdown', ...menu });
      const alertas = [];
      if (d.km_ant > 0 && d.km_nuevo <= d.km_ant) alertas.push('⚠️ El kilometraje no es mayor al de la carga anterior');
      if (r.rend !== '—' && (parseFloat(r.rend) < 1.2 || parseFloat(r.rend) > 4)) alertas.push(`⚠️ Rendimiento fuera de lo normal (${r.rend} km/lt)`);
      if (r.tabTracto === null) alertas.push(`📗 No encontré la hoja ECO#${d.tracto} en el Excel de rendimientos; quedó solo en la bitácora "Diesel"`);
      const destinos = ADMIN_IDS.filter(id => id !== String(chatId));
      for (const id of destinos) {
        for (const f of d.fotos.slice(0, 3)) bot.sendPhoto(id, f, { caption: `⛽ Vale #${d.folio} — ${d.operador} | Tracto #${d.tracto}` }).catch(() => {});
        bot.sendMessage(id,
          `⛽ *Diésel de ${d.operador}* — Tracto #${d.tracto}\n📅 ${isoAMx(d.fecha)} | Vale #${d.folio}\n` +
          `📏 ${d.km_ant || '—'} → ${d.km_nuevo} (${r.difKM || '—'} km) | ⛽ ${d.litros} lts\n📈 ${r.rend} km/lt` +
          (r.tabTracto ? `\n📗 Guardado en la hoja ${r.tabTracto}` : '') +
          (alertas.length ? `\n\n${alertas.join('\n')}` : ''), { parse_mode:'Markdown' }).catch(() => {});
      }
      return;
    }

    if (data === 'ver_semanal') {
      if (!isAdmin(chatId)) return;
      try {
        await dashboard.enviarResumen({ bot, chatIds: [chatId], getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB, panelUrl: panelUrl() });
      } catch (e) { bot.sendMessage(chatId, `⚠️ ${e.message}`); }
      return;
    }

    if (data === 'ver_resumen') {
      if (!isAdmin(chatId)) return;
      const ops    = await getOperadores();
      const viajes = await getViajes();
      bot.sendMessage(chatId,
        `📊 *Resumen*\n\n🚛 Operadores: ${Object.keys(ops).length}\n📋 Viajes: ${viajes.length}\n✅ Confirmados: ${viajes.filter(v=>v.confirmado==='si').length}\n⏳ Pendientes: ${viajes.filter(v=>v.confirmado!=='si').length}`,
        { parse_mode:'Markdown', ...MENU_ADMIN });
      return;
    }
 
  } catch(e) {
    console.error('Error callback:', data, e.message);
    bot.sendMessage(chatId, '❌ No pude completar el paso. Intenta de nuevo.').catch(()=>{});
  }
});
 
// ═══════════════════════════════════════════════════════════
//   MENSAJES DE TEXTO
// ═══════════════════════════════════════════════════════════
on('message', async (msg) => {
  const chatId = msg.chat.id;
  if (!msg.text || msg.text.startsWith('/')) return;
 
  try {
    const st     = await getEstado(chatId);
    const estado = st?.estado;
 
    if (estado === 'nuevo_viaje') {
      const paso        = st.paso;
      const campo       = P_VIAJE[paso].campo;
      const nuevosDatos = { ...st.datos, [campo]: msg.text.trim() };
      const sig         = paso + 1;
      if (sig < P_VIAJE.length) {
        await setEstado(chatId, { estado: 'nuevo_viaje', paso: sig, datos: nuevosDatos });
        bot.sendMessage(chatId, P_VIAJE[sig].pregunta, BTN_CANCELAR);
      } else {
        await setEstado(chatId, { estado: 'nuevo_viaje_revision', datos: nuevosDatos });
        bot.sendMessage(chatId,
          `📋 *Revisa el viaje:*\n\n📅 Fecha:   ${nuevosDatos.fecha}\n🏭 Cliente: ${nuevosDatos.cliente}\n📍 Destino: ${nuevosDatos.destino}\n🕐 Hora:    ${nuevosDatos.hora}\n\n¿Todo correcto?`,
          { parse_mode:'Markdown', reply_markup: { inline_keyboard: [[
            { text: '✅ Guardar', callback_data: 'viaje_guardar' },
            { text: '🔄 Repetir', callback_data: 'viaje_repetir' }
          ]] }});
      }
      return;
    }
 
    if (estado === 'esperando_remision') {
      const { viaje, operador: op, archivos } = st;
      if (msg.text.toLowerCase().trim() === 'listo') {
        if (!archivos || archivos.length === 0) {
          bot.sendMessage(chatId, '⚠️ No mandaste nada todavía.\nManda fotos o números primero, luego escribe *listo*', { parse_mode:'Markdown' });
          return;
        }
        const folio = await guardarRemision(op, viaje, archivos);
        if (whatsapp.receiptEnabled) {
          await storage.once('queue-receipt:' + folio, () => serializar('admin-receipts', async () => {
            const queue = await storage.readState('admin-receipts') || [];
            if (queue.some(item => item.folio === folio)) return;
            const title = 'Remisión de ' + op.nombre + ' · Viaje #' + viaje.idx;
            const details = [title, viaje.cliente, viaje.destino, viaje.fecha, ...archivos.filter(a => a.tipo === 'texto').map(a => a.texto)].filter(Boolean).join('\n');
            const parts = (details.match(/[\s\S]{1,1800}/gu) || []).map(text => ({ text }));
            for (const photo of archivos.filter(a => a.tipo === 'foto')) parts.push({ photo: photo.fileId, title });
            for (const phone of whatsapp.receiptPhones) queue.push({ folio, phone, parts: parts.map(part => ({ ...part })) });
            await storage.writeState('admin-receipts', queue);
          }));
          flushReceipts();
        }
        await clearEstado(chatId);
        notificarAdmins(`📋 *Remisión/Caja de ${op.nombre}*\n📍 ${viaje.destino} — ${viaje.fecha}\n🏭 ${viaje.cliente}`, { parse_mode:'Markdown' });
        for (const archivo of archivos) {
          if (archivo.tipo === 'foto') {
            notificarAdminsFoto(archivo.fileId, `📸 Remisión — ${op.nombre} | ${viaje.destino}`);
          } else {
            notificarAdmins(`📝 ${archivo.texto}`, {});
          }
        }
        const fotos = archivos.filter(archivo => archivo.tipo === 'foto').length;
        bot.sendMessage(chatId, `✅ Remisión guardada.\nFolio de viaje #${viaje.idx}\nDestino: ${viaje.destino}\nFotos: ${fotos}`, MENU_OP);
        return;
      }
      const nuevosArchivos = [...(archivos||[]), { tipo: 'texto', texto: msg.text }];
      await setEstado(chatId, { ...st, archivos: nuevosArchivos });
      bot.sendMessage(chatId, `✅ Guardado. Sigue mandando o escribe *listo*`, { parse_mode:'Markdown' });
      return;
    }
 
    if (estado === 'gastos') {
      const paso  = st.paso;
      const campo = P_GASTOS[paso].campo;
      const texto = msg.text.trim();
      if (NUMERICOS.includes(campo) && !esNumero(texto)) {
        bot.sendMessage(chatId, `❌ Solo números.\n\n${P_GASTOS[paso].pregunta}\n\nEjemplo: 250 o 0`, { parse_mode:'Markdown', ...BTN_CANCELAR });
        return;
      }
      const nuevosDatos = { ...st.datos, [campo]: texto };
      const sig = paso + 1;
      if (sig < P_GASTOS.length) {
        await setEstado(chatId, { estado: 'gastos', paso: sig, datos: nuevosDatos });
        bot.sendMessage(chatId, P_GASTOS[sig].pregunta, BTN_CANCELAR);
      } else {
        const total      = ['comida','aguas','casetas','pension','federales','otros'].reduce((s,k) => s+toNum(nuevosDatos[k]), 0);
        const anticipo   = toNum(nuevosDatos.anticipo);
        const diferencia = anticipo - total;
        await setEstado(chatId, { estado: 'gastos_revision', datos: nuevosDatos });
        bot.sendMessage(chatId, resumenGastos(nuevosDatos, anticipo, total, diferencia), { parse_mode:'Markdown', ...MENU_CONFIRM_GASTOS });
      }
      return;
    }
 
    if (estado === 'carga') {
      const paso  = st.paso;
      const campo = P_CARGA[paso].campo;
      const texto = msg.text.trim();
      if (NUMERICOS.includes(campo) && !esNumero(texto)) {
        bot.sendMessage(chatId, `❌ Solo números.\n\n${P_CARGA[paso].pregunta}`, { parse_mode:'Markdown', ...BTN_CANCELAR });
        return;
      }
      const nuevosDatos = { ...st.datos, [campo]: texto };
      const sig = paso + 1;
      if (sig < P_CARGA.length) {
        await setEstado(chatId, { estado: 'carga', paso: sig, datos: nuevosDatos });
        bot.sendMessage(chatId, P_CARGA[sig].pregunta, BTN_CANCELAR);
      } else {
        const total = toNum(nuevosDatos.comida) + toNum(nuevosDatos.aguas);
        await setEstado(chatId, { estado: 'carga_revision', datos: nuevosDatos });
        bot.sendMessage(chatId,
          `📋 *Revisa tu carga:*\n\n📅 ${nuevosDatos.fecha_carga}\n📍 ${nuevosDatos.lugar}\n🍽️ $${toNum(nuevosDatos.comida).toFixed(2)}\n💧 $${toNum(nuevosDatos.aguas).toFixed(2)}\n\n💰 *Total: $${total.toFixed(2)}*\n\n¿Todo correcto?`,
          { parse_mode:'Markdown', ...MENU_CONFIRM_CARGA });
      }
      return;
    }
 
    if (estado === 'dv') {
      const texto = msg.text.trim();
      if (st.fase === 'fotos') {
        if (texto.toLowerCase() === 'listo') await cerrarFotosVale(chatId, st);
        else bot.sendMessage(chatId, '📸 Manda las fotos del vale y los tickets, o escribe *listo* cuando termines.', { parse_mode:'Markdown' });
      } else if (st.fase === 'preguntas') {
        await responderPreguntaVale(chatId, st, texto);
      } else {
        bot.sendMessage(chatId, 'Toca ✅ Guardar o 🔄 Repetir 👆');
      }
      return;
    }

    if (estado === 'diesel') {
      const paso  = st.paso;
      const campo = P_DIESEL[paso].campo;
      const nuevosDatos = { ...st.datos, [campo]: msg.text.trim() };
      const sig = paso + 1;
      if (sig < P_DIESEL.length) {
        await setEstado(chatId, { estado: 'diesel', paso: sig, datos: nuevosDatos });
        bot.sendMessage(chatId, P_DIESEL[sig].pregunta, BTN_CANCELAR);
      } else {
        await setEstado(chatId, { estado: 'diesel_foto', datos: nuevosDatos });
        bot.sendMessage(chatId, `📸 Manda una *foto del vale*.\n\nSi no tienes escribe *sin foto*`, { parse_mode:'Markdown', ...BTN_CANCELAR });
      }
      return;
    }
 
    if (estado === 'diesel_foto') {
      if (msg.text.toLowerCase().trim() === 'sin foto') {
        await guardarDiesel(chatId, null, st.datos);
      } else {
        bot.sendMessage(chatId, `📸 Manda la foto del vale o escribe *sin foto*`, { parse_mode:'Markdown' });
      }
      return;
    }
 
    if (isAdmin(chatId)) {
      bot.sendMessage(chatId, '¿Qué necesitas?', MENU_ADMIN);
    } else if (!incoming.getStore()?.phone) {
      const ops = await getOperadores();
      const op  = ops[String(chatId)];
      if (op) bot.sendMessage(chatId, `¿Qué necesitas, ${op.nombre}?`, MENU_OP);
    }
 
  } catch(e) {
    console.error('Error message handler:', e.message);
    bot.sendMessage(chatId, '❌ No pude completar el paso. Intenta de nuevo.').catch(()=>{});
  }
});
 
// ═══════════════════════════════════════════════════════════
//   GASTO SEMANAL: comando y carga del Excel (solo admins)
// ═══════════════════════════════════════════════════════════
onText(/\/semanal/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  try {
    await dashboard.enviarResumen({ bot, chatIds: [chatId], getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB, panelUrl: panelUrl() });
  } catch (e) {
    console.error('Error /semanal:', e.message);
    bot.sendMessage(chatId, `⚠️ ${e.message}`);
  }
});

// Repara las fórmulas de diferencia y rendimiento en todas las hojas ECO#NN (si quedaron con #ERROR!)
onText(/\/arreglarformulas/, async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  try {
    const tabs = (await tabsDiesel()).filter(t => /^ECO\s*#/i.test(t.trim()));
    const data = [];
    let filas = 0;
    for (const t of tabs) {
      const res = await getSheets().spreadsheets.values.get({ spreadsheetId: SHEET_DIESEL, range: `${qTab(t)}!A1:A2000` });
      (res.data.values || []).forEach((r, i) => {
        if (i < 2 || r[0] === undefined || String(r[0]).trim() === '') return;
        const n = i + 1;
        data.push({ range: `${qTab(t)}!F${n}`, values: [[fDif(n)]] }, { range: `${qTab(t)}!H${n}`, values: [[fRend(n)]] });
        filas++;
      });
    }
    if (!data.length) return bot.sendMessage(chatId, 'No encontré filas con datos en las hojas ECO#.');
    await getSheets().spreadsheets.values.batchUpdate({ spreadsheetId: SHEET_DIESEL, resource: { valueInputOption: 'USER_ENTERED', data } });
    bot.sendMessage(chatId, `✅ Fórmulas corregidas en ${tabs.length} hoja(s), ${filas} fila(s).`);
  } catch (e) {
    console.error('Error /arreglarformulas:', e.message);
    bot.sendMessage(chatId, `⚠️ No pude corregirlas: ${e.message}`);
  }
});

// El admin manda GASTOS_2026.xlsx al bot → se carga a BASE_EXCEL → se manda el resumen semanal.
on('document', async (msg) => {
  const chatId = msg.chat.id;
  if (!isAdmin(chatId)) return;
  const doc = msg.document;
  if (!/\.xlsx$/i.test(doc.file_name || '')) {
    return bot.sendMessage(chatId, '📎 Para actualizar el gasto semanal mándame el Excel en formato .xlsx');
  }
  try {
    await bot.sendMessage(chatId, '📥 Recibí el Excel, lo estoy cargando...');
    const url = await bot.getFileLink(doc.file_id);
    const resp = await fetch(url);
    if (!resp.ok) throw new Error(`Telegram respondió ${resp.status} al descargar el archivo`);
    const buffer = Buffer.from(await resp.arrayBuffer());
    if (await detectarTipo(buffer) === 'rendimientos') {          // Excel de rendimientos por tractor
      const r = await importarRendimientos({ buffer, getSheets, spreadsheetId: SHEET_DIESEL });
      let t = `✅ *Rendimientos cargados*\n\n`;
      if (r.creadas.length) t += `📗 Hojas creadas: ${r.creadas.join(', ')}\n📄 ${r.filas} cargas pasadas\n`;
      if (r.omitidas.length) t += `\n⏭️ Ya existían y NO las toqué: ${r.omitidas.join(', ')}\n(Así no se borra lo que el bot ya registró.)`;
      t += `\n\nYa pueden reportar diésel con el botón ⛽.`;
      return bot.sendMessage(chatId, t, { parse_mode: 'Markdown' });
    }
    const r = await importarExcel({ buffer, getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB });
    await bot.sendMessage(chatId, `✅ Excel cargado en la pestaña ${r.tab}\n📄 ${r.n} registros (del ${r.desde} al ${r.hasta})`);
    await dashboard.enviarResumen({ bot, chatIds: [chatId], getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB, panelUrl: panelUrl() });
  } catch (e) {
    console.error('Error cargando Excel:', e.message);
    bot.sendMessage(chatId, `⚠️ No pude cargar el Excel: ${e.message}`).catch(() => {});
  }
});

// ═══════════════════════════════════════════════════════════
//   FOTOS
// ═══════════════════════════════════════════════════════════
on('photo', async (msg) => {
  const chatId = msg.chat.id;
  let fileId = msg.photo[msg.photo.length - 1].file_id;
  try {
    const st     = await getEstado(chatId);
    const estado = st?.estado;
    if (process.env.BOT_DATA_DIR && !fileId.startsWith('regis_') &&
        (['dv', 'diesel_foto', 'esperando_remision'].includes(estado) || isAdmin(chatId))) {
      const original = fileId;
      fileId = await storage.savePhoto('telegram:' + original, () => descargarFoto(original));
    }
    if (estado === 'dv') {
      if (st.fase === 'fotos' || st.fase === 'preguntas') {
        const guardada = await procesarFotoVale(chatId, st, fileId);
        if (guardada) { if (st.fase === 'preguntas') await cerrarFotosVale(chatId, st); else await setEstado(chatId, st); }
      } else {
        bot.sendMessage(chatId, 'Toca ✅ Guardar o 🔄 Repetir 👆');
      }
      return;
    }
    if (estado === 'diesel_foto') {
      await guardarDiesel(chatId, fileId, st.datos);
      return;
    }
    if (estado === 'esperando_remision') {
      const nuevosArchivos = [...(st.archivos||[]), { tipo: 'foto', fileId }];
      await setEstado(chatId, { ...st, archivos: nuevosArchivos });
      bot.sendMessage(chatId, `📸 Foto recibida. Sigue mandando o escribe *listo*`, { parse_mode:'Markdown' });
      return;
    }
    if (isAdmin(chatId) && !estado) {                       // foto suelta de un admin = vale de diésel
      if (await iniciarVale(chatId, true)) {
        const st2 = await getEstado(chatId);
        if (await procesarFotoVale(chatId, st2, fileId)) await setEstado(chatId, st2);
      }
      return;
    }
    if (!incoming.getStore()?.phone) bot.sendMessage(chatId, 'Para reportar usa el menú 👇', MENU_OP);
  } catch(e) {
    console.error('Error procesando foto:', e.code || e.name);
    await bot.sendMessage(chatId, '⚠️ No pude guardar la foto. Vuelve a enviarla.');
  }
});
 
// ═══════════════════════════════════════════════════════════
//   DIÉSEL: bitácora (pestaña "Diesel") + hoja de cada tractor (ECO#NN)
// ═══════════════════════════════════════════════════════════
const hoyISO = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Mexico_City' });
const isoAMx = iso => { const [y, m, d] = String(iso).split('-'); return `${d}/${m}/${y}`; };
const qTab   = t => `'${String(t).replace(/'/g, "''")}'`;
const limpio = v => parseFloat(String(v ?? '').replace(/,/g, '')) || 0;
// "ECO#07", "ECO# 8 ", "ECO #9" → coincide con tracto 7, 8, 9
const esTabDelTracto = (titulo, tracto) => {
  const m = String(titulo).trim().match(/^ECO\s*#\s*0*(\d+)$/i);
  return !!m && Number(m[1]) === Number(tracto);
};

/** Como getRows, pero con números reales (sin coma decimal regional) y fechas ya con formato. */
async function getRowsRaw(sheetId, tab) {
  const res = await getSheets().spreadsheets.values.get({
    spreadsheetId: sheetId, range: `${tab}!A:Z`,
    valueRenderOption: 'UNFORMATTED_VALUE', dateTimeRenderOption: 'FORMATTED_STRING',
  });
  return res.data.values || [];
}

async function tabsDiesel() {
  const meta = await getSheets().spreadsheets.get({ spreadsheetId: SHEET_DIESEL, fields: 'sheets.properties.title' });
  return meta.data.sheets.map(h => h.properties.title);
}

/** Último kilometraje conocido del tracto: el mayor entre la bitácora y su hoja ECO#NN. 0 si no hay. */
async function ultimoKm(tracto) {
  let max = 0;
  try {
    const rows = await getRowsRaw(SHEET_DIESEL, 'Diesel');
    const h = rows[0] || [], iT = h.indexOf('Tracto'), iK = h.indexOf('KM Nuevo');
    if (iT >= 0 && iK >= 0) rows.slice(1).forEach(r => { if (Number(r[iT]) === Number(tracto)) max = Math.max(max, limpio(r[iK])); });
  } catch (e) { console.error('ultimoKm bitácora:', e.message); }
  try {
    const titulo = (await tabsDiesel()).find(t => esTabDelTracto(t, tracto));
    if (titulo) {
      const res = await getSheets().spreadsheets.values.get({ spreadsheetId: SHEET_DIESEL, range: `${qTab(titulo)}!D3:D2000`, valueRenderOption: 'UNFORMATTED_VALUE' });
      (res.data.values || []).forEach(r => { if (typeof r[0] === 'number') max = Math.max(max, r[0]); });
    }
  } catch (e) { console.error('ultimoKm hoja tracto:', e.message); }
  return max;
}

/** Agrega la carga en la siguiente fila libre de la hoja del tracto, respetando sus fórmulas. */
async function escribirEnHojaTracto({ fechaISO, vale, operador, tracto, km_nuevo, km_ant, litros, folio }) {
  const titulo = (await tabsDiesel()).find(t => esTabDelTracto(t, tracto));
  if (!titulo) return null;
  const res  = await getSheets().spreadsheets.values.get({ spreadsheetId: SHEET_DIESEL, range: `${qTab(titulo)}!A:I` });
  const colA = res.data.values || [];
  if (colA.some(row => String(row[8] || '').endsWith('[' + folio + ']'))) return titulo;
  let ultima = 2;                                                   // fila 2 = encabezados
  colA.forEach((r, i) => { if (i >= 2 && r[0] !== undefined && String(r[0]).trim() !== '') ultima = i + 1; });
  const f = ultima + 1;
  await updateRow(SHEET_DIESEL, `${qTab(titulo)}!A${f}:I${f}`, [
    fechaISO, Number(vale) || vale, Number(tracto), km_nuevo, km_ant > 0 ? km_ant : '',
    fDif(f), litros, fRend(f),
    `Reportó ${String(operador).replace(/[\r\n]/g, ' ')} [${folio}]`,
  ], 'USER_ENTERED');
  return titulo;
}

function registrarDiesel(datos) {
  return serializar('diesel:guardado', () => guardarRegistroDiesel(datos));
}

async function guardarRegistroDiesel({ fechaISO, vale, operador, tracto, km_nuevo, km_ant, litros, foto, folio }) {
  const difKM = km_ant > 0 ? +(km_nuevo - km_ant).toFixed(1) : 0;
  const rend  = difKM > 0 && litros > 0 ? (difKM / litros).toFixed(2) : '—';
  // 1) bitácora con foto (se crea la pestaña "Diesel" si no existe)
  await asegurarTab(SHEET_DIESEL, 'Diesel');
  const rows = await getRows(SHEET_DIESEL, 'Diesel');
  if (rows.length === 0) await appendRow(SHEET_DIESEL, 'Diesel', ['Fecha','Vale','Operador','Tracto','KM Nuevo','KM Anterior','KM Recorridos','Litros','Rendimiento km/lt','Foto']);
  else if (!(rows[0] || []).includes('Foto')) await updateCell(SHEET_DIESEL, 'Diesel!J1', 'Foto');
  const duplicado = rows.slice(1).some(row => String(row[1]).trim() === String(vale).trim() && row[10] !== folio);
  if (duplicado) return { duplicado: true };
  await appendConFolio(SHEET_DIESEL, 'Diesel', 10, folio, [isoAMx(fechaISO), vale, operador, tracto, km_nuevo, km_ant, difKM, litros, rend === '—' ? '—' : Number(rend), foto || '']);
  // Cada destino usa el mismo folio para reintentar tras escrituras parciales.
  const tabTracto = await escribirEnHojaTracto({ fechaISO, vale, operador, tracto, km_nuevo, km_ant, litros, folio });
  return { difKM, rend, tabTracto };
}

async function asegurarTab(sheetId, titulo) {
  const meta = await getSheets().spreadsheets.get({ spreadsheetId: sheetId, fields: 'sheets.properties.title' });
  if (meta.data.sheets.some(h => h.properties.title === titulo)) return false;
  await getSheets().spreadsheets.batchUpdate({ spreadsheetId: sheetId, resource: { requests: [{ addSheet: { properties: { title: titulo } } }] } });
  return true;
}

async function valeRegistrado(folio) {
  try {
    const rows = await getRowsRaw(SHEET_DIESEL, 'Diesel');
    const h = rows[0] || [], iV = h.indexOf('Vale');
    if (iV < 0) return null;
    const r = rows.slice(1).find(x => String(x[iV]).trim() === String(folio).trim());
    return r ? { fecha: r[h.indexOf('Fecha')] || '', operador: r[h.indexOf('Operador')] || '' } : null;
  } catch (e) { return null; }
}

// ── Diésel con foto: vale + tickets (operador o admin) ────
const DV_VACIO = () => ({ fotos: [], tickets: [], folio: '', fecha: '', importe: 0, precio: 0, litros: 0, litrosComo: '',
  vehiculo: '', operador: '', tracto: '', km_nuevo: 0, km_ant: 0 });
const mxn = n => '$' + Number(n).toLocaleString('es-MX', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

async function descargarFoto(fileId) {
  if (fileId.startsWith('regis_')) return storage.readPhoto(fileId);
  const r = await fetch(await bot.getFileLink(fileId), { signal: AbortSignal.timeout(15000) });
  if (!r.ok) throw new Error(`Telegram respondió ${r.status} al bajar la foto`);
  return Buffer.from(await r.arrayBuffer());
}

async function iniciarVale(chatId, silencioso = false) {
  const datos = DV_VACIO();
  if (!isAdmin(chatId)) {
    const op = (await getOperadores())[String(chatId)];
    if (!op) { bot.sendMessage(chatId, '❌ No estás registrado.\nUsa /registrar NOMBRE TRACTO'); return false; }
    datos.operador = op.nombre; datos.tracto = op.tracto;
  }
  await setEstado(chatId, { estado: 'dv', fase: 'fotos', datos });
  if (!silencioso) {
    bot.sendMessage(chatId,
      `⛽ *Reportar diésel*${datos.tracto ? ' — Tracto #' + datos.tracto : ''}\n\n📸 Manda la *foto del vale* (papel rosa) y la de los *tickets* de la gasolinera, una por una.\nCuando termines escribe *listo*`,
      { parse_mode:'Markdown', ...BTN_CANCELAR });
  }
  return true;
}

/** Lee la foto, junta los datos en el estado y avisa qué entendió. Regresa true si la foto se guardó. */
async function procesarFotoVale(chatId, st, fileId) {
  const d = st.datos;
  let l = null;
  if (vale.disponible()) {
    try {
      const foto = await descargarFoto(fileId);
      l = await vale.leer(foto, isPng(foto) ? 'image/png' : 'image/jpeg');
    }
    catch (e) {
      console.error('Lectura de foto:', e.status || e.code || e.name);
      bot.sendMessage(chatId, '⚠️ No pude leer esa foto automáticamente. La guardo y al final te pregunto los datos.');
    }
  }
  if (l && l.calidad === 'ilegible') {
    bot.sendMessage(chatId, '📸 Esa foto salió *borrosa o ilegible* y no pude leerla.\n\nTómala otra vez con más luz, bien enfocada y completa, y mándala de nuevo.', { parse_mode:'Markdown' });
    return false;
  }
  if (l && l.tipo === 'otro') {
    bot.sendMessage(chatId, '🤔 Eso no parece un vale ni un ticket de diésel. Manda la foto del vale (papel rosa) o del ticket de la gasolinera.');
    return false;
  }
  const dudas = [];
  let resp = '📸 Foto guardada.';
  if (l && l.tipo === 'ticket') {
    const id = l.ticket || `t${d.tickets.length + 1}`;
    if (d.tickets.some(t => t.ticket === id)) {
      bot.sendMessage(chatId, 'ℹ️ Ese ticket ya lo había leído. Sigue con otra foto o escribe *listo*.', { parse_mode:'Markdown' });
      return false;
    }
    if (l.litros) d.tickets.push({ ticket: id, litros: l.litros, importe: l.importe || 0 }); else dudas.push('los litros');
    if (l.precio_litro) d.precio = l.precio_litro;
    if (!d.fecha && l.fecha) d.fecha = l.fecha;
    resp = `🎫 *Ticket leído*\nLitros: ${l.litros || '❓'}\nPrecio: ${l.precio_litro ? mxn(l.precio_litro) + ' por litro' : '❓'}\nTotal: ${l.importe ? mxn(l.importe) : '❓'}`;
    d.fotos.push(fileId);
  } else if (l && l.tipo === 'vale') {
    if (l.folio) d.folio = l.folio; else dudas.push('el número de folio');
    if (l.fecha) d.fecha = l.fecha; else dudas.push('la fecha');
    if (l.importe) d.importe = l.importe; else dudas.push('el importe en pesos');
    if (l.vehiculo) d.vehiculo = l.vehiculo;
    resp = `🧾 *Vale leído*\nFolio: ${l.folio || '❓'}\nFecha: ${l.fecha ? isoAMx(l.fecha) : '❓'}\nImporte: ${l.importe ? mxn(l.importe) : '❓'}`;
    d.fotos.unshift(fileId);                                  // la foto del vale va primero
  } else {
    d.fotos.push(fileId);
  }
  if (dudas.length) resp += `\n\n⚠️ No se alcanza a leer bien: ${dudas.join(', ')}.\nPuedes mandarla de nuevo más clara; si no, sigo y te lo pregunto al final.`;
  resp += `\n\nSigue mandando fotos o escribe *listo*.`;
  bot.sendMessage(chatId, resp, { parse_mode:'Markdown' });
  return true;
}

/** litros del vale = importe del vale ÷ precio por litro; si no hay vale, la suma de los tickets */
function calcularLitros(d) {
  if (d.importe > 0 && d.precio > 0) return { litros: +(d.importe / d.precio).toFixed(3), como: `${mxn(d.importe)} ÷ ${mxn(d.precio)} por litro` };
  const t = d.tickets.reduce((a, x) => a + x.litros, 0);
  if (t > 0) return { litros: +t.toFixed(3), como: `suma de ${d.tickets.length} ticket(s)` };
  return null;
}

/** Avisa de inmediato si el folio ya se registró (evita capturar dos veces la misma carga). */
async function esDuplicadoVale(chatId, d) {
  if (!d.folio) return false;
  const dup = await valeRegistrado(d.folio);
  if (!dup) return false;
  await clearEstado(chatId);
  bot.sendMessage(chatId, `⚠️ El vale *#${d.folio}* ya está registrado (${dup.fecha}, ${dup.operador}). No lo guardé para evitar duplicados.\n\nSi es otra carga con el mismo número, avisa a Fabiola.`,
    { parse_mode:'Markdown', ...(isAdmin(chatId) ? MENU_ADMIN : MENU_OP) });
  return true;
}

async function cerrarFotosVale(chatId, st) {
  const d = st.datos;
  if (d.fotos.length === 0) return bot.sendMessage(chatId, '📸 Primero manda la foto del vale (y los tickets).');
  if (await esDuplicadoVale(chatId, d)) return;
  const c = calcularLitros(d);
  if (c && !(d.litrosComo === 'capturado a mano')) { d.litros = c.litros; d.litrosComo = c.como; }
  await avanzarVale(chatId, st);
}

const faltanteVale = d => !d.tracto ? 'operador' : !d.folio ? 'folio' : !d.fecha ? 'fecha' : !(d.litros > 0) ? 'litros' : !(d.km_nuevo > 0) ? 'km_nuevo' : null;
const PREG_VALE = {
  folio:    '🔢 No pude leer el *número de vale (folio)*. ¿Cuál es?',
  fecha:    '📅 ¿Fecha de la carga?\nToca "Hoy" o escribe la fecha (20/Abr o 20/04/2026)',
  litros:   '⛽ No pude sacar los litros. ¿Cuántos litros fueron *en total* en el vale?',
  km_nuevo: '📏 ¿Kilometraje actual del odómetro?',
};

async function avanzarVale(chatId, st) {
  const f = faltanteVale(st.datos);
  if (!f) return irRevisionVale(chatId, st);
  st.estado = 'dv'; st.fase = 'preguntas'; st.preg = f;
  await setEstado(chatId, st);
  if (f === 'operador') {
    const botones = Object.values(await getOperadores()).map(o => [{ text: `${o.nombre} — Tracto #${o.tracto}`, callback_data: `dv_op_${o.chatId}` }]);
    botones.push([{ text: '❌ Cancelar', callback_data: 'cancelar' }]);
    return bot.sendMessage(chatId, '👤 ¿De qué operador es esta carga?', { reply_markup: { inline_keyboard: botones } });
  }
  bot.sendMessage(chatId, PREG_VALE[f], { parse_mode:'Markdown', ...(f === 'fecha' ? BTN_HOY : BTN_CANCELAR) });
}

async function responderPreguntaVale(chatId, st, texto) {
  const d = st.datos, f = st.preg;
  let ok = true;
  if (f === 'operador') return bot.sendMessage(chatId, 'Toca el nombre del operador 👆');
  if (f === 'folio') { if (/^\d{3,10}$/.test(texto)) { d.folio = texto; if (await esDuplicadoVale(chatId, d)) return; } else ok = false; }
  else if (f === 'fecha') {
    const ser = texto.toLowerCase() === 'hoy' ? dashboard.hoyMX() : dashboard.parseFecha(texto);
    if (ser == null || ser > dashboard.hoyMX()) ok = false; else d.fecha = dashboard.serialAISO(ser);
  } else if (f === 'litros' || f === 'km_nuevo') {
    if (esNumero(texto) && toNum(texto) > 0) { d[f] = toNum(texto); if (f === 'litros') d.litrosComo = 'capturado a mano'; } else ok = false;
  }
  if (!ok) bot.sendMessage(chatId, '❌ No entendí ese dato, intenta de nuevo.');
  await avanzarVale(chatId, st);
}

async function irRevisionVale(chatId, st) {
  const d = st.datos;
  d.km_ant = await ultimoKm(d.tracto);
  st.fase = 'revision'; await setEstado(chatId, st);
  const dif  = d.km_ant > 0 ? +(d.km_nuevo - d.km_ant).toFixed(1) : 0;
  const rend = dif > 0 && d.litros > 0 ? (dif / d.litros).toFixed(2) : '—';
  let t = `📋 *Revisa la carga de diésel:*\n\n👤 ${d.operador} — Tracto #${d.tracto}\n🧾 Vale:       ${d.folio}\n📅 Fecha:      ${isoAMx(d.fecha)}\n` +
          `⛽ Litros:     ${d.litros}${d.litrosComo ? ' (' + d.litrosComo + ')' : ''}\n` +
          `📏 KM anterior: ${d.km_ant > 0 ? d.km_ant : 'no encontrado'}\n📏 KM actual:  ${d.km_nuevo}\n🛣️ Recorridos: ${dif > 0 ? dif : '—'}\n` +
          `📈 Rendimiento: ${rend} km/lt\n📸 Fotos: ${d.fotos.length}\n`;
  if (d.km_ant > 0 && d.km_nuevo <= d.km_ant) t += `\n⚠️ *El kilometraje es menor o igual al de la carga anterior (${d.km_ant}).* Si te equivocaste, toca Repetir.\n`;
  if (rend !== '—' && (parseFloat(rend) < 1.2 || parseFloat(rend) > 4)) t += `\n⚠️ *Rendimiento fuera de lo normal.* Revisa kilometraje y litros.\n`;
  if (dashboard.hoyMX() - dashboard.parseFecha(d.fecha) > 45) t += `\n⚠️ *La fecha tiene más de 45 días.* Revísala.\n`;
  t += `\n¿Todo correcto?`;
  bot.sendMessage(chatId, t, { parse_mode:'Markdown', ...MENU_CONFIRM_DV });
}

// Flujo del admin (registrar diésel de cualquier operador)
async function guardarDiesel(chatId, fotoFileId, d) {
  try {
    const folio = await folioBorrador(chatId, await getEstado(chatId));
    const r = await registrarDiesel({ fechaISO: hoyISO(), vale: d.vale, operador: d.operador, tracto: d.tracto,
      km_nuevo: toNum(d.km_nuevo), km_ant: toNum(d.km_ant), litros: toNum(d.litros), foto: fotoFileId || '', folio });
    await clearEstado(chatId);
    if (r.duplicado) return bot.sendMessage(chatId, 'Ese número de vale ya está registrado.', MENU_ADMIN);
    bot.sendMessage(chatId, `⛽ *Diésel registrado* ✅\n\nOperador: ${d.operador}\nTracto: #${d.tracto}\nKM recorridos: ${r.difKM}\nRendimiento: ${r.rend} km/lt\nVale: #${d.vale}${r.tabTracto ? '\n📗 Guardado en ' + r.tabTracto : ''}`, { parse_mode:'Markdown', ...MENU_ADMIN });
    if (fotoFileId) notificarAdminsFoto(fotoFileId, `⛽ Vale — ${d.operador} | Tracto #${d.tracto} | ${isoAMx(hoyISO())}`);
    notificarAdmins(`⛽ *Diésel* — ${d.operador} | Tracto #${d.tracto} | KM: ${r.difKM} | ${r.rend} km/lt | Vale #${d.vale}`, { parse_mode:'Markdown' });
  } catch (e) {
    console.error('Error guardando diesel:', e.message);
    bot.sendMessage(chatId, '⚠️ Error guardando diésel.', MENU_ADMIN);
  }
}

// ── ERRORES GLOBALES ──────────────────────────────────────
bot.on('error', e => console.error('Bot error:', e.message));
process.on('uncaughtException',  e => console.error('uncaughtException:', e.message));
process.on('unhandledRejection', e => console.error('unhandledRejection:', e?.code || e?.name));
 
// ═══════════════════════════════════════════════════════════
//   DASHBOARD ADMIN
// ═══════════════════════════════════════════════════════════
app.get('/dashboard', (req, res) => {

  res.sendFile(path.join(__dirname, 'public', 'vista-admin.html'));
});
 
app.get('/api/admin', async (req, res) => {

  try {
    const ops        = await getOperadores();
    const viajes     = await getViajes();
    const rowsGastos = await getRows(SHEET_BOT, 'Gastos');
    const headers    = rowsGastos[0] || [];
    const col        = (nombre) => headers.findIndex(h => h === nombre);
    const gastos = rowsGastos.slice(1).map(r => ({
      fecha:      r[col('Fecha')]       || '',
      operador:   r[col('Operador')]    || '',
      destino:    r[col('Destino')]     || '',
      cliente:    r[col('Cliente')]     || '',
      total:      parseFloat(r[col('Total')])      || 0,
      diferencia: parseFloat(r[col('Diferencia')]) || 0,
    })).reverse();
    const marcador = Object.values(ops).map(o => ({
      nombre: o.nombre, tracto: o.tracto, chatId: o.chatId,
      viajes: viajes.filter(v => v.operador.toLowerCase().trim() === o.nombre.toLowerCase().trim() && v.confirmado === 'si').length
    })).sort((a, b) => b.viajes - a.viajes);
    const notices = await storage.readState('trip-notices') || {};
    const trips = await Promise.all(viajes.map(async viaje => ({
      ...viaje, aviso: await noticeForTrip(storage, notices, viaje),
    })));
    res.json({ ok: true, operadores: Object.values(ops), viajes: trips.reverse(), gastos, marcador, cambiosViaje: pilotOnly });
  } catch (e) {
    console.error('Error API admin:', e.message);
    res.json({ ok: false, error: e.message });
  }
});
 
app.post('/api/admin/viaje', async (req, res) => {
  try {
    const fields = ['fecha', 'cliente', 'destino', 'hora', 'operador'];
    const [fecha, cliente, destino, hora, operador] = fields.map(name =>
      typeof req.body?.[name] === 'string' ? req.body[name].trim() : '');
    if (!fecha || !cliente || !destino || [fecha, cliente, destino, hora, operador].some(value => value.length > 150)) {
      return res.status(400).json({ ok: false, error: 'Completa la fecha, el cliente y el destino con un máximo de 150 caracteres por campo.' });
    }
    if (pilotOnly && operador) {
      const choices = Object.values(await getOperadores()).filter(op => op.nombre === operador);
      if (choices.length !== 1 || !whatsapp.isLinked(choices[0].chatId)) {
        return res.status(400).json({ ok: false, error: 'Selecciona un operador habilitado en WhatsApp.' });
      }
    }
    const idx = await saveViaje({ fecha, cliente, destino, hora: hora || 'Sin cita', operador });
    if (pilotOnly) return res.json({ ok: true, idx, avisoEnCola: !!operador });
    if (operador) {
      const ops = await getOperadores();
      const op  = Object.values(ops).find(o => o.nombre.toLowerCase() === operador.toLowerCase());
      if (op && !(await avisarWhatsApp(op, { id: idx, destination: destino, date: fecha, time: hora || 'Por confirmar', client: cliente }))) bot.sendMessage(op.chatId, `🚛 *¡Tienes un nuevo viaje!*\n\n📍 *Destino:* ${destino}\n📅 *Fecha:* ${fecha}\n🕐 *Hora:* ${hora || 'Por confirmar'}\n🏭 *Cliente:* ${cliente}\n\n¿Puedes confirmarlo?`, { parse_mode: 'Markdown', ...MENU_OP });
    }
    notificarAdmins(`📋 Viaje #${idx} creado desde dashboard\n📍 ${destino} | 📅 ${fecha} | 🏭 ${cliente}${operador ? '\n🚛 Asignado a: ' + operador : ''}`, { parse_mode: 'Markdown' });
    res.json({ ok: true, idx });
  } catch (e) {
    console.error('Error POST viaje:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

app.post('/api/admin/viaje/actualizar', async (req, res) => {
  if (!pilotOnly) return res.sendStatus(404);
  const { idx, original, cambios, cancelar } = req.body || {};
  if (!/^\d+$/.test(String(idx)) || !original || (!cancelar && !cambios)) return res.sendStatus(400);
  try {
    const result = await serializar('viajes:numeracion', async () => {
      const rows = await getRows(SHEET_BOT, 'Viajes');
      const fields = ['fecha', 'cliente', 'destino', 'hora', 'operador', 'confirmado', 'folio'];
      const matching = rows.map((row, index) => ({ row, index })).filter(({ row }) =>
        String(row[0]) === String(idx) && row[8] !== 'cancelado' &&
        fields.every((name, i) => String(row[i + 1] || '') === String(original[name] || '')));
      if (matching.length !== 1) return { status: 409, error: 'El viaje cambió o hay dos registros idénticos. Recarga antes de editarlo.' };
      const { row, index } = matching[0];
      if (cancelar === true) {
        await updateRow(SHEET_BOT, `Viajes!G${index + 1}:I${index + 1}`, ['si', row[7] || '', 'cancelado']);
        return { status: 200 };
      }
      const values = fields.slice(0, 5).map(field => typeof cambios[field] === 'string' ? cambios[field].trim() : '');
      if (values.some(value => value.length > 150) || values.slice(0, 3).some(value => !value)) {
        return { status: 400, error: 'Completa la fecha, el cliente y el destino.' };
      }
      if (values[4] && !Object.values(await getOperadores()).some(op => op.nombre === values[4])) {
        return { status: 400, error: 'El operador ya no está disponible.' };
      }
      await updateRow(SHEET_BOT, `Viajes!B${index + 1}:G${index + 1}`, [...values, values[4] === row[5] ? row[6] || '' : '']);
      return { status: 200 };
    });
    res.status(result.status).json({ ok: result.status === 200, error: result.error });
  } catch (error) {
    console.error('Actualización de viaje:', error.code || error.name);
    res.status(503).json({ ok: false, error: 'No se pudo guardar el cambio.' });
  }
});

app.post('/api/admin/viaje/reintentar', async (req, res) => {
  if (!pilotOnly) return res.sendStatus(404);
  try {
    const { idx, original } = req.body || {};
    const trips = (await getViajes()).filter(trip => String(trip.idx) === String(idx) &&
      ['fecha', 'cliente', 'destino', 'hora', 'operador', 'folio'].every(name => String(trip[name] || '') === String(original?.[name] || '')));
    if (trips.length !== 1 || !(await requestNoticeRetry(storage, trips[0]))) {
      return res.status(409).json({ ok: false, error: 'No hay un aviso fallido para reenviar.' });
    }
    res.json({ ok: true });
  } catch (error) {
    console.error('Reintento de aviso:', error.code || error.name);
    res.status(503).json({ ok: false, error: 'No se pudo programar el reintento.' });
  }
});

// ── NUEVOS ENDPOINTS: CAJA / REMISIONES / DIÉSEL / CARGAS ──
app.get('/api/admin/remisiones', async (req, res) => {

  try {
    const rows    = await getRows(SHEET_BOT, 'Remisiones');
    const headers = rows[0] || [];
    const col     = (nombre) => headers.findIndex(h => h === nombre);
    const remisiones = rows.slice(1).map(r => ({
      fecha:      r[col('Fecha')]          || '',
      operador:   r[col('Operador')]       || '',
      tracto:     r[col('Tracto')]         || '',
      cliente:    r[col('Cliente')]        || '',
      destino:    r[col('Destino')]        || '',
      fechaViaje: r[col('Fecha Viaje')]    || '',
      datos:      r[col('Datos Remision')] || '',
      tieneFotos: r[col('Tiene Fotos')]    || 'No',
      fotos: r[col('Fotos')] || '',
      folio: r[col('Folio')] || '',
      viaje: r[col('Viaje')] || '',
      viajeFolio: r[col('FolioViaje')] || '',
    })).reverse();
    res.json({ ok: true, remisiones });
  } catch (e) {
    console.error('Error API remisiones:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

app.get('/api/admin/caja', async (req, res) => {

  try {
    const rows    = await getRows(SHEET_BOT, 'Remisiones');
    const headers = rows[0] || [];
    const col     = (nombre) => headers.findIndex(h => h === nombre);
    const caja = rows.slice(1).map((r, i) => {
      const tieneDatos = (r[col('Datos Remision')] || '').trim().length > 0;
      const tieneFotos = r[col('Tiene Fotos')] === 'Sí';
      return {
        numero:        i + 1,
        fecha:         r[col('Fecha')]          || '',
        operador:      r[col('Operador')]       || '',
        cliente:       r[col('Cliente')]        || '',
        destino:       r[col('Destino')]        || '',
        estado:        (tieneDatos || tieneFotos) ? 'Recibida' : 'Pendiente',
        observaciones: r[col('Datos Remision')] || '',
      };
    }).reverse();
    const recibidas  = caja.filter(c => c.estado === 'Recibida').length;
    const pendientes = caja.length - recibidas;
    res.json({ ok: true, caja, recibidas, pendientes });
  } catch (e) {
    console.error('Error API caja:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

app.get('/api/admin/diesel', async (req, res) => {

  try {
    const rows    = await getRowsRaw(SHEET_DIESEL, 'Diesel');
    const headers = rows[0] || [];
    const col     = (nombre) => headers.findIndex(h => h === nombre);
    const diesel = rows.slice(1).map(r => ({
      fecha:        r[col('Fecha')]                 || '',
      vale:         r[col('Vale')]                  || '',
      operador:     r[col('Operador')]              || '',
      tracto:       r[col('Tracto')]                || '',
      kmNuevo:      parseFloat(r[col('KM Nuevo')])      || 0,
      kmAnterior:   parseFloat(r[col('KM Anterior')])   || 0,
      kmRecorridos: parseFloat(r[col('KM Recorridos')]) || 0,
      litros:       parseFloat(r[col('Litros')])        || 0,
      rendimiento:  r[col('Rendimiento km/lt')]     || '—',
      foto:         r[col('Foto')]                  || '',
      folio:        r[col('Folio')]                 || '',
    })).reverse();
    res.json({ ok: true, diesel });
  } catch (e) {
    console.error('Error API diesel:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// Sirve la foto del vale guardada en Telegram (solo con el token del panel)
app.get('/api/admin/foto', async (req, res) => {

  const id = String(req.query.id || '');
  if (!/^[A-Za-z0-9_-]{10,250}$/.test(id)) return res.status(400).send('Foto inválida');
  try {
    const data = await descargarFoto(id);
    res.set({ 'Content-Type': isPng(data) ? 'image/png' : 'image/jpeg', 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff' });
    res.send(data);
  } catch (e) {
    console.error('Error API foto:', e.message);
    res.status(404).send('Foto no disponible');
  }
});

app.get('/api/admin/cargas', async (req, res) => {

  try {
    const rows    = await getRows(SHEET_BOT, 'Cargas');
    const headers = rows[0] || [];
    const col     = (nombre) => headers.findIndex(h => h === nombre);
    const cargas = rows.slice(1).map(r => ({
      fecha:    r[col('Fecha')]    || '',
      operador: r[col('Operador')] || '',
      tracto:   r[col('Tracto')]   || '',
      lugar:    r[col('Lugar')]    || '',
      comida:   parseFloat(r[col('Comida')]) || 0,
      aguas:    parseFloat(r[col('Aguas')])  || 0,
    })).reverse();
    res.json({ ok: true, cargas });
  } catch (e) {
    console.error('Error API cargas:', e.message);
    res.json({ ok: false, error: e.message });
  }
});
 
app.get('/api/admin/semanal', async (req, res) => {

  try {
    const ref = /^\d{4}-\d{2}-\d{2}$/.test(req.query.ref || '') ? req.query.ref : null;
    const datos = await dashboard.datosSemanales({ getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB, ref });
    res.json({ ok: true, ...datos });
  } catch (e) {
    console.error('Error API semanal:', e.message);
    res.json({ ok: false, error: e.message });
  }
});

// ═══════════════════════════════════════════════════════════
//   ARRANQUE
// ═══════════════════════════════════════════════════════════
storage.ready().then(() => app.listen(PORT, async () => {
  if (whatsapp.receiptEnabled) setInterval(flushReceipts, 30000).unref();
  whatsapp.startTurnaliaNotices();
  console.log(`🚛 Servidor en puerto ${PORT}`);
  console.log(`Administradores configurados: ${ADMIN_IDS.length}`);
  console.log(vale.disponible() ? `🔎 Lectura automática de vales: ACTIVA (${vale.proveedor()})` : '🔎 Lectura automática de vales: desactivada (falta ANTHROPIC_API_KEY o GEMINI_API_KEY)');
  if (pilotOnly) {
    if (process.env.WHATSAPP_TRIP_NOTICES === 'true') {
      startTripNotices({ storage, getViajes, getOperadores, whatsapp,
        recoveryFolio: process.env.WHATSAPP_TRIP_RECOVERY_FOLIO });
    }
    if (process.env.WHATSAPP_OPERATOR_REMINDERS === 'true') {
      startOperatorReminders({ storage, getOperadores, whatsapp });
    }
    return;
  }
  try {
    if (ADMIN_IDS.length) dashboard.programar({ bot, chatIds: ADMIN_IDS, getSheets, spreadsheetId: SHEET_BOT, tab: DASH_TAB, panelUrl: panelUrl(), expr: DASH_CRON });
  } catch (e) { console.error('❌ No se pudo programar el resumen semanal:', e.message); }
 
  if (!WEBHOOK_URL) {
    console.error('❌ Falta WEBHOOK_URL en variables de entorno.');
    return;
  }
  try {
    await telegram.setWebHook(new URL('/webhooks/telegram', WEBHOOK_URL).href, { secret_token: TELEGRAM_SECRET });
    console.log('Webhook de Telegram registrado');
  } catch(e) {
    console.error('Error registrando webhook de Telegram:', e.code || e.name);
  }
})).catch(error => {
  console.error('No se pudo iniciar el almacenamiento:', error.code || error.name);
  process.exitCode = 1;
});
