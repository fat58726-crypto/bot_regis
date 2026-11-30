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
}, async (_chat, phone, message) => {
  const choice = message.interactive?.list_reply?.id;
  const selected = /^demo_[0-3]$/.test(choice || '') ? labels[Number(choice.at(-1))] : null;
  await whatsapp.sendText(phone, selected
    ? selected + '. Esta es una prueba del menú. Aquí no se guardan registros.'
    : 'Hola, soy el bot de Transportes Regis. ¿Qué necesitas?', menu);
});

const app = express();
app.use(express.json({ verify(req, _res, bytes) { req.whatsAppBody = bytes; } }));
app.get('/health', (_req, res) => res.send('ok'));
whatsapp.register(app);
app.listen(Number(process.env.PORT) || 3000);
