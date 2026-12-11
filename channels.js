'use strict';

const { createHmac, timingSafeEqual, createHash, randomUUID } = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

function equal(left, right) {
  const a = Buffer.from(String(left ?? ''));
  const b = Buffer.from(String(right ?? ''));
  return a.length === b.length && timingSafeEqual(a, b);
}

function checked(response, operation) {
  if (!response.ok) throw new Error(operation + ' HTTP ' + response.status);
  return response;
}

function createWhatsApp(env, sendUpdate, storage) {
  const links = JSON.parse(env.WHATSAPP_OPERATORS || '{}');
  const adminPhone = env.WHATSAPP_ADMIN_PHONE || '';
  if (adminPhone && (!/^[1-9]\d{7,14}$/.test(adminPhone) || Object.hasOwn(links, adminPhone))) {
    throw new Error('Número de administración inválido o duplicado');
  }
  const copyPhone = env.WHATSAPP_RECEIPT_COPY_PHONE || '';
  if (copyPhone && !/^[1-9]\d{7,14}$/.test(copyPhone)) throw new Error('Número de copias de remisiones inválido');
  const receiptPhones = [...new Set([adminPhone, copyPhone].filter(Boolean))];
  const byChat = new Map();
  for (const [phone, chat] of Object.entries(links)) {
    if (!/^[1-9]\d{7,14}$/.test(phone) || !/^\d+$/.test(String(chat)) || byChat.has(String(chat))) {
      throw new Error('WHATSAPP_OPERATORS debe vincular cada teléfono a un chat único');
    }
    byChat.set(String(chat), phone);
  }
  const active = env.WHATSAPP_ENABLED === 'true';
  if (active && (!env.WHATSAPP_PHONE_ID || !env.WHATSAPP_TOKEN || !env.WHATSAPP_APP_SECRET ||
      !env.WHATSAPP_VERIFY_TOKEN || !/^v\d+\.\d+$/.test(env.WHATSAPP_API_VERSION || '') ||
      !env.WHATSAPP_TRIP_TEMPLATE || !env.BOT_DATA_DIR)) {
    throw new Error('Configuración incompleta de WhatsApp');
  }

  const base = 'https://graph.facebook.com/' + env.WHATSAPP_API_VERSION + '/';
  const headers = { Authorization: 'Bearer ' + env.WHATSAPP_TOKEN };
  const windows = new Map();
  const pricesAdIds = new Set([
    env.WHATSAPP_PURITITOGUSTO_AD_ID,
    ...(env.WHATSAPP_PURITITOGUSTO_EXTRA_AD_IDS || '').split(',').map(id => id.trim()),
  ].filter(id => typeof id === 'string' && /^\d+$/.test(id)));
  const pricesReply = env.WHATSAPP_PURITITOGUSTO_PRICES_REPLY;
  const adRepliesInFlight = new Map();
  const consultasEnCurso = new Map();

  function registeredPhone(phone) {
    if (typeof phone !== 'string' || !phone) return '';
    if (receiptPhones.includes(phone) || Object.hasOwn(links, phone)) return phone;
    if (env.WHATSAPP_PILOT_ONLY !== 'true') return '';
    const alternative = /^521\d{10}$/.test(phone) ? '52' + phone.slice(3)
      : /^52\d{10}$/.test(phone) ? '521' + phone.slice(2) : '';
    return alternative && (receiptPhones.includes(alternative) || Object.hasOwn(links, alternative)) ? alternative : '';
  }

  async function send(phone, payload) {
    const response = await fetch(base + env.WHATSAPP_PHONE_ID + '/messages', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, ...payload }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      const code = Number(data.error?.code) || 0;
      const subcode = Number(data.error?.error_subcode) || 0;
      throw Object.assign(new Error('WhatsApp mensajes HTTP ' + response.status), { code: `WA_${response.status}_${code}_${subcode}` });
    }
    const data = await response.json();
    return data.messages?.[0]?.id;
  }

  async function sendText(phone, text, options = {}) {
    const choices = (options.reply_markup?.inline_keyboard || []).flat()
      .filter(item => item.callback_data);
    const title = (label, size) => Array.from(label).slice(0, size).join('');
    if (!choices.length || Array.from(text).length > 1024) {
      let messageId;
      for (let start = 0; start < text.length; start += 2000) {
        messageId = await send(phone, { type: 'text', text: { body: text.slice(start, start + 2000) } });
      }
      if (!choices.length) return messageId;
      text = 'Selecciona una opción.';
    }
    if (choices.length <= 3) {
      return send(phone, { type: 'interactive', interactive: {
        type: 'button', body: { text }, action: { buttons: choices.map(item => ({
          type: 'reply', reply: { id: item.callback_data, title: title(item.text, 20) },
        })) },
      } });
    }
    for (let start = 0; start < choices.length; start += 10) {
      await send(phone, { type: 'interactive', interactive: {
        type: 'list', body: { text }, action: { button: 'Ver opciones', sections: [{
          rows: choices.slice(start, start + 10).map(item => ({
            id: item.callback_data, title: title(item.text, 24),
            ...(Array.from(item.text).length > 24 ? { description: title(item.text, 72) } : {}),
          })),
        }] },
      } });
    }
  }

  const definitions = {
    assigned: {
      name: env.WHATSAPP_TRIP_TEMPLATE,
      intro: 'Transportes Regis te asignó el viaje',
      prompt: 'Confirma que recibiste la asignación.',
    },
    updated: {
      name: 'regis_viaje_actualizado_v1',
      intro: 'Transportes Regis actualizó el viaje',
      prompt: 'Consulta los datos actualizados en Mis viajes.',
    },
    cancelled: {
      name: 'regis_viaje_cancelado_v1',
      intro: 'Transportes Regis canceló tu asignación al viaje',
      prompt: 'Consulta Mis viajes para ver tus asignaciones vigentes.',
    },
  };
  const approved = new Set();
  const templateStatus = new Map();
  const language = env.WHATSAPP_TEMPLATE_LOCALE || 'es_MX';
  const details = '\nDestino: {{2}}\nFecha: {{3}}\nHora: {{4}}\nCliente: {{5}}\n';
  const sample = ['42', 'León, Gto.', '02/12/2026', '08:00', 'Cliente de ejemplo'];

  async function openWindow(phone) {
    const stamp = Math.max(windows.get(phone) || 0, await storage?.readState('window-' + phone) || 0);
    return Date.now() - stamp < 24 * 60 * 60 * 1000;
  }

  async function operatorReminder(chat, weekly) {
    const phone = active && byChat.get(String(chat));
    if (!phone || !await openWindow(phone)) return null;
    const text = weekly
      ? 'Es el cierre de semana. Comparte tus gastos en Regis.'
      : '¿Necesitas algo?';
    const button = weekly
      ? { text: 'Registrar gastos', callback_data: 'iniciar_gastos' }
      : { text: 'Menú de Regis', callback_data: 'regis_menu' };
    const id = await sendText(phone, text, { reply_markup: { inline_keyboard: [[button]] } });
    if (!id) throw new Error('Meta no devolvió el ID del recordatorio');
    return id;
  }

  async function assignment(chat, trip, kind = 'assigned') {
    const phone = active && byChat.get(String(chat));
    if (!phone) return false;
    const { id, destination, date, time, client } = trip;
    const definition = definitions[kind];
    if (await openWindow(phone)) {
      const body = definition.intro + ' #' + id + '\n📍 ' + destination + (kind === 'cancelled' ? '' :
        '\n📅 ' + date + '\n🕐 ' + time + '\n🏭 ' + client);
      const button = kind === 'assigned'
        ? { text: 'Confirmar viaje', callback_data: 'elegir_viaje_' + id }
        : { text: 'Mis viajes', callback_data: 'mis_viajes' };
      return sendText(phone, body, { reply_markup: { inline_keyboard: [[button]] } });
    }
    if (!definition.name || definition.name === 'unused_in_operator_pilot' ||
        (env.WHATSAPP_WABA_ID && !approved.has(kind))) return false;
    const values = kind === 'cancelled' ? [id, destination] : [id, destination, date, time, client];
    const components = [{ type: 'body', parameters: values.map(value =>
      ({ type: 'text', text: String(value || '').replace(/\s+/g, ' ').trim() || 'Por confirmar' })) }];
    if (kind === 'assigned') {
      components.push({ type: 'button', sub_type: 'quick_reply', index: '0', parameters: [
        { type: 'payload', payload: 'elegir_viaje_' + id },
      ] });
    }
    return send(phone, { type: 'template', template: { name: definition.name, language: { code: language }, components } });
  }

  let tokenChecked = false;
  let templateAccount = env.WHATSAPP_WABA_ID;
  async function checkTripTemplate() {
    if (!/^\d+$/.test(env.WHATSAPP_WABA_ID || '')) return;

    if (!tokenChecked) {
      tokenChecked = true;
      const checks = [
        ['número', env.WHATSAPP_PHONE_ID, 'id,display_phone_number'],
        ['cuenta empresarial', env.WHATSAPP_WABA_ID, 'id,name'],
      ];
      const candidate = '1602804991616398';
      try {
        const response = await fetch(base + candidate + '/phone_numbers?fields=id&limit=100', {
          headers, signal: AbortSignal.timeout(8000),
        });
        const result = await response.json();
        if (response.ok && result.data?.some(phone => String(phone.id) === env.WHATSAPP_PHONE_ID)) {
          templateAccount = candidate;
          console.log('Diagnóstico WhatsApp: cuenta de plantillas alternativa vinculada al número configurado');
        } else {
          console.log('Diagnóstico WhatsApp cuenta alternativa: HTTP ' + response.status +
            ' código ' + (Number(result.error?.code) || 0) + '/' + (Number(result.error?.error_subcode) || 0));
        }
      } catch (error) {
        console.error('Diagnóstico WhatsApp cuenta alternativa:', error.code || error.name);
      }
      await Promise.all(checks.map(async ([label, id, fields]) => {
        try {
          const result = await fetch(base + id + '?fields=' + encodeURIComponent(fields), {
            headers, signal: AbortSignal.timeout(8000),
          });
          const data = await result.json();
          const detail = result.ok ? 'acceso confirmado' :
            'HTTP ' + result.status + ' código ' + (Number(data.error?.code) || 0) + '/' + (Number(data.error?.error_subcode) || 0);
          console.log('Diagnóstico WhatsApp ' + label + ': ' + detail);
        } catch (error) {
          console.error('Diagnóstico WhatsApp ' + label + ': ' + (error.code || error.name));
        }
      }));
    }
    const endpoint = base + templateAccount + '/message_templates';
    async function request(url, options = {}) {
      const response = await fetch(url, { ...options, headers: { ...headers, 'Content-Type': 'application/json' }, signal: AbortSignal.timeout(12000) });
      const data = await response.json();
      if (!response.ok) throw new Error('Meta plantillas HTTP ' + response.status + ' código ' + (Number(data.error?.code) || 0));
      return data;
    }

    for (const [kind, definition] of Object.entries(definitions)) {
      const { name, intro, prompt } = definition;
      const query = new URLSearchParams({ name, fields: 'name,status,language,category' });
      const templates = await request(endpoint + '?' + query);
      const found = templates.data?.find(template => template.name === name && template.language === language);
      const components = [{
        type: 'BODY', text: intro + ' #{{1}}.' + (kind === 'cancelled' ? '\nDestino: {{2}}\n' : details) + prompt,
        example: { body_text: [kind === 'cancelled' ? sample.slice(0, 2) : sample] },
      }];
      if (kind === 'assigned') components.push({ type: 'BUTTONS', buttons: [{ type: 'QUICK_REPLY', text: 'Confirmar viaje' }] });
      const result = found || await request(endpoint, { method: 'POST', body: JSON.stringify({
        name, language, category: 'UTILITY', components,
      }) });
      if (result.status === 'APPROVED' && result.category === 'UTILITY') approved.add(kind);
      else approved.delete(kind);
      const next = String(result.status || 'SIN_ESTADO').replace(/[^A-Z_]/g, '');
      if (next !== templateStatus.get(kind)) console.log('Plantilla de viaje', name + ':', next);
      templateStatus.set(kind, next);
    }
  }

  async function download(id) {
    if (!/^\d+$/.test(id)) throw new Error('ID de foto inválido');
    const metadata = checked(await fetch(base + id + '?phone_number_id=' + encodeURIComponent(env.WHATSAPP_PHONE_ID), {
      headers, signal: AbortSignal.timeout(12000),
    }), 'WhatsApp referencia');
    const { url, mime_type: mime, file_size: bytes } = await metadata.json();
    if (!['image/jpeg', 'image/png'].includes(mime) || Number(bytes) > 5 * 1024 * 1024) {
      throw new Error('Formato o tamaño de imagen no permitido');
    }
    const response = checked(await fetch(url, { headers, signal: AbortSignal.timeout(15000) }), 'WhatsApp foto');
    return Buffer.from(await response.arrayBuffer());
  }

  const attendanceEnabled = ['piloto', 'padron'].includes(env.ASISTENCIA_INTEGRACION);
  const attendanceReplies = new Map();
  async function attendanceRequest(action, payload) {
    if (!(env.ASISTENCIA_PILOTO_KEY?.length >= 32)) throw new Error('Falta la clave de asistencia');
    const response = await fetch('https://asistenciabot-webhook-prueba.up.railway.app/integracion/' + action, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { Authorization: 'Bearer ' + env.ASISTENCIA_PILOTO_KEY, 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...payload, line: env.WHATSAPP_PHONE_ID }),
    });
    if (!response.ok) throw Object.assign(new Error('Integración de asistencia'), { code: 'ASISTENCIA_HTTP_' + response.status });
    return response.json();
  }

  function startTurnaliaNotices() {
    if (!active || !attendanceEnabled || env.WHATSAPP_TURNALIA_NOTICES !== 'true') return;
    const cursorKey = 'turnalia-notices-cursor';
    const clock = new Intl.DateTimeFormat('es-MX', {
      timeZone: 'America/Mexico_City', dateStyle: 'short', timeStyle: 'short',
    });
    let running = false;
    let connected = false;
    async function poll() {
      if (running) return;
      running = true;
      try {
        let since = await storage.readState(cursorKey);
        const now = Date.now();
        if (!Number.isSafeInteger(since)) {
          since = now;
          await storage.writeState(cursorKey, since);
        }
        since = Math.max(since, now - 23 * 3600000);
        const until = Math.min(now - 10000, since + 600000);
        if (until <= since) return;
        const { destination, records } = await attendanceRequest('turnalia', { since, until });
        if (!/^52\d{6}1786$/.test(destination) || !Array.isArray(records) || records.length > 200) {
          throw new Error('Respuesta de Turnalia inválida');
        }
        if (!connected) console.log('Turnalia WhatsApp: conexión con asistencia verificada');
        connected = true;
        for (const record of records) {
          const { id, name, movement, instant } = record;
          const time = Date.parse(instant);
          if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id) ||
              typeof name !== 'string' || !name.trim() || name.length > 240 ||
              !['entrada', 'salida'].includes(movement) || !Number.isFinite(time)) {
            console.warn('Turnalia WhatsApp: checada inválida omitida');
            continue;
          }
          const key = 'turnalia-notice-' + id;
          if (await storage.readState(key)) continue;
          await storage.writeState(key, { status: 'submitting' });
          try {
            const values = [name.replace(/\s+/g, ' ').trim(), movement, clock.format(time)];
            const metaId = await send(destination, { type: 'template', template: {
              name: 'regis_aviso_asistencia_v1', language: { code: 'es_MX' },
              components: [{ type: 'body', parameters: values.map(text => ({ type: 'text', text })) }],
            } });
            if (!metaId) throw new Error('Falta el ID de WhatsApp');
            await storage.writeState('asistencia-meta-' + metaId, 'turnalia');
            await storage.writeState(key, { status: 'accepted', metaId });
            console.log('Turnalia WhatsApp: aviso aceptado por Meta');
          } catch (error) {
            // A timeout can occur after Meta accepted the message; do not send a duplicate.
            await storage.writeState(key, { status: 'review' });
            console.warn('Turnalia WhatsApp: revisar envío de aviso', error.code || error.name);
          }
        }
        await storage.writeState(cursorKey, until);
      } catch (error) {
        connected = false;
        console.warn('Turnalia WhatsApp: conexión pendiente', error.code || error.name);
      } finally {
        running = false;
      }
    }
    setInterval(poll, 30000).unref();
  }

  async function attendanceReply(event, result) {
    const { respuesta, aviso } = result;
    if (!respuesta) return result.handled === true;
    let pending = attendanceReplies.get(event.id);
    if (!pending) {
      pending = storage.once('asistencia-respuesta:' + event.id, async () => {
        const linkedPhone = registeredPhone(event.from);
        const menu = linkedPhone && linkedPhone !== adminPhone
          ? { reply_markup: { inline_keyboard: [[{ text: 'Menú de Regis', callback_data: 'regis_menu' }]] } }
          : undefined;
        const metaId = respuesta.tipo === 'ubicacion'
          ? await send(event.from, { type: 'interactive', interactive: {
              type: 'location_request_message', body: { text: respuesta.mensaje }, action: { name: 'send_location' },
            } })
          : await sendText(event.from, respuesta.mensaje, menu);
        if (!metaId) throw new Error('Meta no devolvió el ID de la respuesta de asistencia');
        await storage.writeState('asistencia-meta-' + metaId, 'respuesta');
        console.log('Asistencia WhatsApp: respuesta aceptada por Meta');
        if (aviso && /^52\d{6}1786$/.test(aviso.destino)) {
          const [nombre, movimiento, hora] = aviso.datos;
          try {
            const avisoId = aviso.plantilla ? await send(aviso.destino, { type: 'template', template: {
              name: 'regis_aviso_asistencia_v1', language: { code: 'es_MX' },
              components: [{ type: 'body', parameters: aviso.datos.map(text => ({ type: 'text', text })) }],
            } }) : await sendText(aviso.destino, 'Transportes Regis. ' + nombre + ' registró ' + movimiento + ' · ' + hora);
            if (!avisoId) throw new Error('Meta no devolvió el ID del aviso');
            await storage.writeState('asistencia-meta-' + avisoId, 'aviso');
            console.log('Asistencia WhatsApp: aviso al supervisor aceptado por Meta');
          } catch (error) {
            console.error('Asistencia WhatsApp: aviso al supervisor falló', error.code || error.name);
          }
        }
      }).finally(() => attendanceReplies.delete(event.id));
      attendanceReplies.set(event.id, pending);
    }
    await pending;
    return true;
  }

  async function routeAttendance(message) {
    if (!attendanceEnabled || !/^[1-9]\d{7,14}$/.test(message.from || '') ||
        typeof message.id !== 'string' || !message.id) return false;
    if (env.ASISTENCIA_INTEGRACION === 'piloto' &&
        (!/^52\d{6}0666$/.test(env.ASISTENCIA_PILOTO_WA || '') ||
         message.from.replace(/^521(?=\d{10}$)/, '52') !== env.ASISTENCIA_PILOTO_WA)) return false;
    const event = { id: message.id, from: message.from, timestamp: message.timestamp };
    if (message.type === 'text' && typeof message.text?.body === 'string') {
      const text = message.text.body.trim().toUpperCase();
      if (!/^(?:ENTRADA(?:\s+(?:[01]?\d|2[0-3])(?::[0-5]\d)?)?|SALIDA|ESTADO|ACTIVAR AVISOS)$/.test(text)) return false;
      return attendanceReply(event, await attendanceRequest('evento', { ...event, text }));
    }
    if (message.type !== 'location') return false;
    const { latitude, longitude } = message.location || {};
    if (!Number.isFinite(latitude) || Math.abs(latitude) > 90 ||
        !Number.isFinite(longitude) || Math.abs(longitude) > 180) return false;
    // La consulta no contiene coordenadas. El servicio vuelve a validar la vigencia al registrar.
    const pending = await attendanceRequest('pendiente', event);
    if (pending.respuesta) return attendanceReply(event, pending);
    if (!pending.handled) return false;
    return attendanceReply(event, await attendanceRequest('evento', { ...event, location: { latitude, longitude } }));
  }

  function register(app) {
    if (!active) return;
    app.get('/webhooks/whatsapp', (req, res) => {
      if (req.query['hub.mode'] !== 'subscribe' || !equal(req.query['hub.verify_token'], env.WHATSAPP_VERIFY_TOKEN)) return res.sendStatus(403);
      res.type('text').send(String(req.query['hub.challenge'] ?? ''));
    });
    app.post('/webhooks/whatsapp', async (req, res) => {
      if (!req.whatsAppBody) return res.sendStatus(400);
      const signature = 'sha256=' + createHmac('sha256', env.WHATSAPP_APP_SECRET).update(req.whatsAppBody).digest('hex');
      if (!equal(req.get('x-hub-signature-256'), signature)) return res.sendStatus(403);
      try {
        let attendanceFailed = false;
        for (const entry of req.body.entry || []) {
          for (const change of entry.changes || []) {
            const isConfiguredLine = String(change.value?.metadata?.phone_number_id) === env.WHATSAPP_PHONE_ID;
            const messageCount = Array.isArray(change.value?.messages) ? change.value.messages.length : 0;
            if (env.WHATSAPP_PILOT_ONLY === 'true') {
              console.log('Webhook WhatsApp recibido:', change.field === 'messages' ? 'messages' : 'otro campo',
                'línea configurada:', isConfiguredLine, 'mensajes:', messageCount);
            }
            if (!isConfiguredLine) continue;
            if (attendanceEnabled && change.field === 'messages') {
              const statuses = (change.value.statuses || []).filter(status =>
                typeof status.id === 'string' && ['sent', 'delivered', 'read', 'failed'].includes(status.status));
              for (const status of statuses) {
                const tipo = await storage.readState('asistencia-meta-' + status.id);
                if (tipo) {
                  console.log('Asistencia WhatsApp: estado Meta', tipo === 'turnalia' ? 'aviso de Turnalia' : tipo === 'aviso' ? 'aviso al supervisor' : 'respuesta',
                    status.status, Number(status.errors?.[0]?.code) || 0);
                }
              }
            }
            if (adminPhone || env.WHATSAPP_TRIP_NOTICES === 'true') {
              for (const status of change.value.statuses || []) {
                if (typeof status.id !== 'string' || !['sent', 'delivered', 'read', 'failed'].includes(status.status)) continue;
                if (status.status === 'failed') {
                  console.warn('WhatsApp informó un fallo de entrega. Código:', Number(status.errors?.[0]?.code) || 0);
                }
                const key = 'delivery-' + status.id;
                const existing = await storage.readState(key);
                const rank = { sent: 1, failed: 2, delivered: 3, read: 4 };
                if (!existing || rank[status.status] > rank[existing.status]) {
                  await storage.writeState(key, { status: status.status, at: Number(status.timestamp) * 1000 || Date.now() });
                }
              }
            }
            for (const message of change.value.messages || []) {
              const phone = message.from;
              if (pricesAdIds.size && pricesReply && message.id && /^[1-9]\d{7,14}$/.test(phone || '') &&
                  message.referral?.source_type === 'ad' && pricesAdIds.has(message.referral.source_id)) {
                const key = 'purititogusto-ad:' + message.id;
                let reply = adRepliesInFlight.get(key);
                if (!reply) {
                  reply = storage.once(key, async () => {
                    if (!await sendText(phone, pricesReply)) throw new Error('Meta no devolvió ID de la respuesta');
                    console.log('PurititoGusto: Meta aceptó la respuesta de precios');
                  }).finally(() => adRepliesInFlight.delete(key));
                  adRepliesInFlight.set(key, reply);
                }
                await reply;
                continue;
              }
              const configuredPhone = registeredPhone(phone);
              if (message.id && configuredPhone) {
                const stamp = Math.min(Date.now(), Number(message.timestamp) * 1000);
                const known = windows.get(configuredPhone) || 0;
                if (Number.isFinite(stamp) && stamp > known) {
                  windows.set(configuredPhone, stamp);
                  if (receiptPhones.includes(configuredPhone) || env.WHATSAPP_TRIP_NOTICES === 'true' || env.WHATSAPP_OPERATOR_REMINDERS === 'true') {
                    const key = 'window-' + configuredPhone;
                    if (stamp > (await storage.readState(key) || 0)) await storage.writeState(key, stamp);
                  }
                }
              }
              if (change.field === 'messages') {
                try {
                  if (await routeAttendance(message)) continue;
                } catch (error) {
                  attendanceFailed = true;
                  console.error('Asistencia WhatsApp: fallo al procesar', error.code || error.name);
                  continue;
                }
              }
              // El piloto solo consulta el estado del remitente verificado por Meta.
              if (message.id && message.type === 'text' && message.text?.body?.trim().toUpperCase() === 'ESTADO' &&
                  /^52\d{10}$/.test(env.ASISTENCIA_PILOTO_WA || '') &&
                  phone?.replace(/^521(?=\d{10}$)/, '52') === env.ASISTENCIA_PILOTO_WA &&
                  env.ASISTENCIA_PILOTO_KEY?.length >= 32) {
                let consulta = consultasEnCurso.get(message.id);
                if (!consulta) {
                  consulta = storage.once('asistencia-estado:' + message.id, async () => {
                  const response = checked(await fetch('https://asistenciabot-webhook-prueba.up.railway.app/integracion/estado', {
                    method: 'POST',
                    headers: { Authorization: 'Bearer ' + env.ASISTENCIA_PILOTO_KEY, 'X-Remitente-WA': phone },
                    redirect: 'error', signal: AbortSignal.timeout(8000),
                  }), 'Consulta de asistencia');
                  if (!await sendText(phone, await response.text())) throw new Error('Meta no confirmó la respuesta de asistencia');
                  }).finally(() => consultasEnCurso.delete(message.id));
                  consultasEnCurso.set(message.id, consulta);
                }
                await consulta;
                continue;
              }
              if (!message.id || !configuredPhone) {
                if (env.WHATSAPP_PILOT_ONLY === 'true') {
                  console.log('Webhook WhatsApp omitido:', message.id ? 'remitente sin vínculo' : 'mensaje sin ID');
                }
                continue;
              }
              if (configuredPhone === copyPhone && configuredPhone !== adminPhone && !Object.hasOwn(links, configuredPhone)) {
                if (message.type === 'text' && /^remisiones$/i.test(message.text?.body?.trim() || '')) {
                  await storage.once('receipt-chat:' + message.id, () => sendText(phone, 'Las remisiones nuevas y las pendientes se enviarán a este chat.'));
                }
                continue;
              }
              const chat = configuredPhone === adminPhone ? 'whatsapp-admin' : String(links[configuredPhone]);
              await sendUpdate(chat, phone, message);
              if (env.WHATSAPP_PILOT_ONLY === 'true') console.log('Webhook WhatsApp procesado para remitente vinculado');
            }
          }
        }
        res.sendStatus(attendanceFailed ? 503 : 200);
      } catch (e) {
        console.error('Webhook WhatsApp:', e.code || e.name);
        res.sendStatus(503);
      }
    });
  }
  async function receiptImage(phone, bytes, caption) {
    const mime = isPng(bytes) ? 'image/png' : 'image/jpeg';
    const form = new FormData();
    form.append('messaging_product', 'whatsapp');
    form.append('type', mime);
    form.append('file', new Blob([bytes], { type: mime }), isPng(bytes) ? 'remision.png' : 'remision.jpg');
    const response = checked(await fetch(base + env.WHATSAPP_PHONE_ID + '/media', {
      method: 'POST', headers, body: form, signal: AbortSignal.timeout(30000),
    }), 'WhatsApp adjunto');
    const { id } = await response.json();
    if (!id) throw new Error('Meta no devolvió referencia de adjunto');
    return send(phone, { type: 'image', image: { id, caption: caption.slice(0, 1024) } });
  }
  return { receiptEnabled: active && !!adminPhone, receiptPhones, adminPhone, receiptWindow: openWindow,
    receiptImage, register, sendText, assignment, startTurnaliaNotices, operatorReminder, checkTripTemplate, download,
    isLinked: chat => active && byChat.has(String(chat)) };
}

function createStorage(root) {
  const digest = value => createHash('sha256').update(value).digest('hex');
  const file = (dir, id) => path.resolve(root, dir, id);
  async function exists(filename) {
    try { await fs.access(filename); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  return {
    async readState(key) {
      if (!root) return null;
      try { return JSON.parse(await fs.readFile(file('events', digest('state:' + key)), 'utf8')); }
      catch (error) { if (error.code === 'ENOENT') return null; throw error; }
    },
    async writeState(key, value) {
      const target = file('events', digest('state:' + key));
      const temporary = target + '.' + randomUUID() + '.tmp';
      await fs.writeFile(temporary, JSON.stringify(value), { mode: 0o600 });
      await fs.rename(temporary, target);
    },
    async ready() {
      if (!root) return;
      await Promise.all(['events', 'photos'].map(dir => fs.mkdir(path.resolve(root, dir), { recursive: true, mode: 0o700 })));
    },
    async once(key, run) {
      if (!root || !key) return run();
      const target = file('events', digest(key));
      if (await exists(target)) return;
      await run();
      await fs.writeFile(target, '', { mode: 0o600 });
    },
    async savePhoto(key, load) {
      if (!root) throw new Error('Falta almacenamiento de comprobantes');
      const id = 'regis_' + digest(key);
      const target = file('photos', id);
      if (!(await exists(target))) {
        const data = await load();
        if (data.length > 5 * 1024 * 1024 || (!isJpeg(data) && !isPng(data))) throw new Error('Imagen inválida');
        await fs.writeFile(target + '.tmp', data, { mode: 0o600 });
        await fs.rename(target + '.tmp', target);
      }
      return id;
    },
    readPhoto(id) {
      if (!root || !/^regis_[a-f0-9]{64}$/.test(id)) throw new Error('Referencia inválida');
      return fs.readFile(file('photos', id));
    },
  };
}

const isJpeg = bytes => bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
const isPng = bytes => bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));

module.exports = { createWhatsApp, createStorage, equal, isPng };
