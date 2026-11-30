'use strict';

const { randomUUID } = require('node:crypto');

const cancel = { text: 'Cancelar', callback_data: 'admin_cancel' };
const menu = (...options) => ({ reply_markup: { inline_keyboard: [...options, cancel].map(item => [item]) } });
const newTrip = { text: 'Nuevo viaje', callback_data: 'admin_new' };
const save = { text: 'Guardar y avisar', callback_data: 'admin_save' };
const fields = [
  ['cliente', 'Escribe el nombre del cliente.'],
  ['destino', 'Escribe el destino del viaje.'],
  ['fecha', 'Escribe la fecha como DD/MM/AAAA.'],
  ['hora', 'Escribe la hora como HH:MM, o escribe Sin cita.'],
];

function validDate(text) {
  const parts = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(text);
  if (!parts) return false;
  const [, d, m, y] = parts.map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

async function adminWhatsApp({ phone, message, storage, whatsapp, getOperadores, saveViaje }) {
  const key = 'whatsapp-admin-' + phone;
  const action = message.interactive?.button_reply?.id || message.interactive?.list_reply?.id;
  const text = String(message.text?.body || '').trim();
  const reply = (body, options) => whatsapp.sendText(phone, body, options);
  const operators = async () => Object.values(await getOperadores()).filter(op => whatsapp.isLinked(op.chatId));
  let draft = await storage.readState(key);

  if (action === 'admin_cancel') {
    await storage.writeState(key, null);
    return reply('Captura cancelada.', menu(newTrip));
  }

  if (action === 'admin_new') {
    const choices = await operators();
    if (choices.length === 0) return reply('No hay operadores habilitados para WhatsApp.');
    draft = { step: 'operator', folio: randomUUID(), trip: {} };
    await storage.writeState(key, draft);
    return reply('Elige el operador para el nuevo viaje.', menu(...choices.map(op => ({
      text: op.nombre + ' · Tracto ' + op.tracto, callback_data: 'admin_operator_' + op.chatId,
    }))));
  }

  if (action?.startsWith('admin_operator_') && draft?.step === 'operator') {
    const op = (await operators()).find(item => String(item.chatId) === action.slice('admin_operator_'.length));
    if (!op) return reply('Esa ficha ya no está disponible. Vuelve a tocar Nuevo viaje.', menu(newTrip));
    draft.operatorId = String(op.chatId);
    draft.trip.operador = op.nombre;
    draft.step = 0;
    await storage.writeState(key, draft);
    return reply(fields[0][1], menu());
  }

  if (action === 'admin_save' && draft?.step === 'review') {
    const op = (await operators()).find(item => String(item.chatId) === draft.operatorId);
    if (!op || op.nombre !== draft.trip.operador) return reply('La ficha cambió. Inicia otra captura.', menu(newTrip));
    const idx = await saveViaje({ ...draft.trip, folio: draft.folio });
    await storage.writeState(key, { step: 'saved', idx });
    return reply('Viaje #' + idx + ' guardado para ' + op.nombre + '. El aviso se enviará según la disponibilidad de WhatsApp.', menu(newTrip));
  }

  if (action === 'admin_save' && draft?.step === 'saved') {
    return reply('El viaje #' + draft.idx + ' ya quedó guardado.', menu(newTrip));
  }

  if (typeof draft?.step === 'number' && text && !/^(hola|menú|menu)$/i.test(text)) {
    const [field, prompt] = fields[draft.step];
    if (text.length > 100 || (field === 'fecha' && !validDate(text)) ||
        (field === 'hora' && !/^(?:[01]\d|2[0-3]):[0-5]\d$|^sin cita$/i.test(text))) {
      return reply('Revisa el formato. ' + prompt, menu());
    }
    draft.trip[field] = text;
    draft.step = draft.step + 1 < fields.length ? draft.step + 1 : 'review';
    await storage.writeState(key, draft);
  }

  if (typeof draft?.step === 'number') return reply(fields[draft.step][1], menu());
  if (draft?.step === 'review') {
    const { operador, cliente, destino, fecha, hora } = draft.trip;
    return reply(['Revisa la asignación', 'Operador: ' + operador, 'Cliente: ' + cliente,
      'Destino: ' + destino, 'Fecha: ' + fecha, 'Hora: ' + hora].join('\n'), menu(save));
  }
  return reply('Menú de administración de Transportes Regis.', menu(newTrip));
}

module.exports = { adminWhatsApp };
