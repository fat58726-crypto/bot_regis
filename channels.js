'use strict';

const { createHmac, timingSafeEqual, createHash } = require('node:crypto');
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

function createWhatsApp(env, sendUpdate) {
  const links = JSON.parse(env.WHATSAPP_OPERATORS || '{}');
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

  async function send(phone, payload) {
    const response = await fetch(base + env.WHATSAPP_PHONE_ID + '/messages', {
      method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messaging_product: 'whatsapp', to: phone, ...payload }),
      signal: AbortSignal.timeout(15000),
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => ({}));
      const code = Number(detail.error?.code) || 0;
      const subcode = Number(detail.error?.error_subcode) || 0;
      throw Object.assign(new Error('WhatsApp mensajes HTTP ' + response.status), { code: 'WA_' + response.status + '_' + code + '_' + subcode });
    }
  }

  async function sendText(phone, text, options = {}) {
    const choices = (options.reply_markup?.inline_keyboard || []).flat()
      .filter(item => item.callback_data);
    const title = (label, size) => Array.from(label).slice(0, size).join('');
    if (!choices.length || Array.from(text).length > 1024) {
      for (let start = 0; start < text.length; start += 2000) {
        await send(phone, { type: 'text', text: { body: text.slice(start, start + 2000) } });
      }
      if (!choices.length) return;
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

  async function assignment(chat, trip) {
    const phone = active && byChat.get(String(chat));
    if (!phone) return false;
    const { id, destination, date, time, client } = trip;
    if (Date.now() - (windows.get(phone) || 0) < 24 * 60 * 60 * 1000) {
      await sendText(phone, '🚛 Viaje #' + id + '\n📍 ' + destination + '\n📅 ' + date +
        '\n🕐 ' + time + '\n🏭 ' + client, { reply_markup: { inline_keyboard: [[
        { text: 'Confirmar viaje', callback_data: 'elegir_viaje_' + id },
      ]] } });
    } else {
      await send(phone, { type: 'template', template: {
        name: env.WHATSAPP_TRIP_TEMPLATE, language: { code: env.WHATSAPP_TEMPLATE_LOCALE || 'es_MX' },
        components: [
          { type: 'body', parameters: [id, destination, date, time, client].map(value =>
            ({ type: 'text', text: String(value).replace(/\s+/g, ' ').trim() || 'Por confirmar' })) },
          { type: 'button', sub_type: 'quick_reply', index: '0', parameters: [
            { type: 'payload', payload: 'elegir_viaje_' + id },
          ] },
        ],
      } });
    }
    return true;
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
        for (const entry of req.body.entry || []) {
          for (const change of entry.changes || []) {
            if (String(change.value?.metadata?.phone_number_id) !== env.WHATSAPP_PHONE_ID) continue;
            for (const message of change.value.messages || []) {
              let phone = message.from;
              if (env.WHATSAPP_PILOT_ONLY === 'true' && !Object.hasOwn(links, phone) && /^521\d{10}$/.test(phone)) {
                phone = '52' + phone.slice(3);
              }
              if (!Object.hasOwn(links, phone) || !message.id) continue;
              const chat = String(links[phone]);
              const stamp = Math.min(Date.now(), Number(message.timestamp) * 1000);
              if (Number.isFinite(stamp)) windows.set(phone, Math.max(windows.get(phone) || 0, stamp));
              await sendUpdate(chat, phone, message);
            }
          }
        }
        res.sendStatus(200);
      } catch (e) {
        console.error('Webhook WhatsApp:', e.code || e.name);
        res.sendStatus(503);
      }
    });
  }
  return { register, sendText, assignment, download, isLinked: chat => active && byChat.has(String(chat)) };
}

function createStorage(root) {
  const digest = value => createHash('sha256').update(value).digest('hex');
  const file = (dir, id) => path.resolve(root, dir, id);
  async function exists(filename) {
    try { await fs.access(filename); return true; }
    catch (error) { if (error.code === 'ENOENT') return false; throw error; }
  }
  return {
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
