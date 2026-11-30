'use strict';

// Connectivity check for the WhatsApp sandbox. It has no access to operational records.
const express = require('express');
const { createWhatsApp } = require('./channels');

const labels = ['Confirmar viaje', 'Reportar gastos', 'Registrar carga', 'Reportar diésel'];
const menu = { reply_markup: { inline_keyboard: labels.map((text, index) =>
  [{ text, callback_data: 'demo_' + index }]) } };
const whatsapp = createWhatsApp({
  ...process.env,
  WHATSAPP_TRIP_TEMPLATE: 'unused_in_connectivity_check',
  BOT_DATA_DIR: '/tmp',
}, async (chat, phone, message) => {
  const choice = message.interactive?.list_reply?.id;
  const selected = /^demo_[0-3]$/.test(choice || '') ? labels[Number(choice.at(-1))] : null;
  const text = selected
    ? selected + '. Esta es una prueba del menú. Aquí no se guardan registros.'
    : (chat === '8688604866' || chat === '8688604867'
      ? 'Hola, Mary. Tracto 7. ¿Qué necesitas?'
      : 'Hola, soy el bot de Transportes Regis. ¿Qué necesitas?');
  let to = phone;
  try {
    await whatsapp.sendText(to, text, menu);
  } catch (error) {
    if (error.graphCode !== 131030 || !/^521\d{10}$/.test(phone)) throw error;
    to = '52' + phone.slice(3);
    await whatsapp.sendText(to, text, menu);
  }
  console.log('Meta aceptó el menú de prueba de Regis');
});

const app = express();
app.use(express.json({ verify(req, _res, bytes) { req.whatsAppBody = bytes; } }));
app.get('/health', (_req, res) => res.send('ok'));
whatsapp.register(app);
app.listen(Number(process.env.PORT) || 3000);

async function subscribePilot() {
  const { createHmac } = require('node:crypto');
  const token = process.env.WHATSAPP_TOKEN;
  const proof = createHmac('sha256', process.env.WHATSAPP_APP_SECRET).update(token).digest('hex');
  const endpoint = 'https://graph.facebook.com/' + process.env.WHATSAPP_API_VERSION +
    '/1785989692502433/subscribed_apps?appsecret_proof=' + proof;
  const headers = { Authorization: 'Bearer ' + token };
  async function request(method) {
    const response = await fetch(endpoint, { method, headers, signal: AbortSignal.timeout(12000) });
    const data = await response.json();
    if (!response.ok) throw new Error('HTTP ' + response.status + ', Meta ' + (data.error?.code || '') + '/' + (data.error?.error_subcode || ''));
    return data;
  }
  const hasRegis = result => result.data?.some(app => app.whatsapp_business_api_data?.id === '1855103429009467' || app.id === '1855103429009467');
  if (!hasRegis(await request('GET'))) {
    const result = await request('POST');
    if (!result.success) throw new Error('Meta no confirmó la suscripción');
    if (!hasRegis(await request('GET'))) throw new Error('Meta todavía no muestra la app de Regis en la cuenta');
  }
  console.log('Meta confirmó la suscripción de Bot Regis a la cuenta de prueba');
}

subscribePilot().catch(error => console.error('Suscripción Meta:', error.message));
