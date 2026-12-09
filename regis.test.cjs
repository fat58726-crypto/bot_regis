'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHmac } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const net = require('node:http');
const Module = require('node:module');
const nativeFetch = global.fetch;

test('piloto con Express, Sheets y proveedores simulados', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'regis-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const express = require('express');
  const app = express();
  let server;
  app.listen = (_port, callback) => { server = net.createServer(app).listen(0, '127.0.0.1', callback); return server; };
  t.after(() => server?.close());
  Object.assign(process.env, {
    BOT_TOKEN: 'dummy:token', TELEGRAM_WEBHOOK_SECRET: 'dummy_telegram_test_secret_0123456789',
    DASHBOARD_USERS: '{"dispatch":"only-for-testing-1234567"}',
    BOT_DATA_DIR: root, WHATSAPP_ENABLED: 'true', WHATSAPP_ONLY: 'true',
    WHATSAPP_API_VERSION: 'v26.0', WHATSAPP_PHONE_ID: '789',
    WHATSAPP_TOKEN: 'mock-token', WHATSAPP_APP_SECRET: 'mock-secret', WHATSAPP_VERIFY_TOKEN: 'mock-verify',
    WHATSAPP_TRIP_TEMPLATE: 'aviso_viaje',
    WHATSAPP_OPERATORS: '{"5215550000000":"123456","5215550000001":"654321"}',
    WHATSAPP_ADMIN_PHONE: '525550000123', WHATSAPP_RECEIPT_COPY_PHONE: '525550000999',
    GOOGLE_CREDENTIALS: '{}', GEMINI_API_KEY: '',
  });
  delete process.env.WEBHOOK_URL;
  const pilot = process.env.REGIS_TEST_PILOT === 'true';
  process.env.WHATSAPP_PILOT_ONLY = String(pilot);
  delete process.env.ANTHROPIC_API_KEY;
  const tables = {
    Estado: [['chatId','estado_json']],
    Operadores: [['chatId','nombre','tracto'], ['123456','Rafael','9'], ['654321','Ana','8']],
    Viajes: [['idx','fecha','cliente','destino','hora','operador','confirmado'], ['1','10/12','Cliente','León','08:00','Rafael','']],
    Remisiones: [], Gastos: [], Cargas: [], Diesel: [],
  };
  const outbound = [];
  let failClear = false;
  const originalLoad = Module._load;
  const results = rows => ({ data: { values: rows.map(row => [...row]) } });
  Module._load = function (name, ...args) {
    if (name === 'express') return Object.assign(() => app, express);
    if (name === 'node-telegram-bot-api') return class {
      on() {}
      sendMessage() { return Promise.resolve(); }
      sendPhoto() { return Promise.resolve(); }
    };

    if (name === 'googleapis') return { google: {
      auth: { GoogleAuth: class {} },
      sheets: () => ({ spreadsheets: {
        get: async () => ({ data: { sheets: [{ properties: { title: 'Diesel' } }] } }),
        values: {
          get: async ({ range }) => results(tables[range.split('!')[0]] || []),
          append: async ({ range, resource }) => { tables[range.split('!')[0]].push([...resource.values[0]]); },
          update: async ({ range, resource }) => {
            const [tab, cell] = range.split('!');
            const row = Number(cell.match(/\d+/)[0]) - 1;
            const col = cell.charCodeAt(0) - 65;
            const values = resource.values[0];
            if (failClear && tab === 'Estado' && values[1] === '{"estado":null}') {
              failClear = false;
              throw new Error('simulación Sheets fuera de servicio');
            }
            tables[tab][row] ||= [];
            values.forEach((value, index) => { tables[tab][row][col + index] = value; });
          },
        },
      } }),
    } };
    return originalLoad.call(this, name, ...args);
  };
  t.after(() => { Module._load = originalLoad; global.fetch = nativeFetch; });
  global.fetch = async (url, options) => {
    const href = String(url);
    if (href.startsWith('http://127.0.0.1:')) return nativeFetch(url, options);
    if (href.endsWith('/789/media')) return Response.json({ id: 'mock-upload' });
    if (href.endsWith('/789/messages')) {
      outbound.push(JSON.parse(options.body));
      return Response.json({ messages: [{ id: 'mock' }] });
    }
    if (href.includes('/345?')) return Response.json({ url: 'https://mock.local/photo', mime_type: 'image/jpeg', file_size: 8 });
    if (href === 'https://mock.local/photo') return new Response(Buffer.from([255,216,255,1,2,3,4,5]));
    throw new Error('Solicitud externa inesperada');
  };
  require('./index');
  for (let i = 0; !server?.listening && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
  const base = 'http://127.0.0.1:' + server.address().port;
  const panel = { Authorization: 'Basic ' + Buffer.from('dispatch:only-for-testing-1234567').toString('base64') };
  const call = (route, options) => nativeFetch(base + route, options);
  const phone = '5215550000000';
  function inbound(id, payload, from = phone, valid = true) {
    const body = JSON.stringify({ entry: [{ changes: [{ value: {
      metadata: { phone_number_id: '789' }, messages: [{ id, from, timestamp: Date.now() / 1000, ...payload }],
    } }] }] });
    const digest = createHmac('sha256', 'mock-secret').update(body).digest('hex');
    return call('/webhooks/whatsapp', { method: 'POST', headers: {
      'Content-Type': 'application/json', 'X-Hub-Signature-256': valid ? 'sha256=' + digest : 'invalid',
    }, body });
  }
  const text = body => ({ type: 'text', text: { body } });
  const button = id => ({ type: 'interactive', interactive: { button_reply: { id } } });

  assert.equal((await call('/health')).status, 200);
  assert.equal((await call('/dashboard?token=regis2024')).status, 401);
  assert.equal((await call('/vista-admin.html')).status, 401);
  assert.equal((await call('/api/admin/foto?id=1234567890')).status, 401);
  assert.equal((await call('/dashboard', { headers: panel })).status, 200);
  assert.equal((await call('/webhooks/telegram', { method: 'POST' })).status, pilot ? 404 : 403);
  assert.equal(await (await call('/webhooks/whatsapp?hub.mode=subscribe&hub.verify_token=mock-verify&hub.challenge=abc')).text(), 'abc');
  assert.equal((await inbound('a', text('Menú'), phone, false)).status, 403);
  assert.equal((await inbound('a', text('Menú'), '525550000009')).status, 200);
  assert.equal(outbound.length, 0);
  assert.equal((await inbound('a', text('Menú'))).status, 200);
  assert.equal(outbound.at(-1).interactive.action.sections[0].rows.length, 5);
  await inbound('a', text('Menú'));
  assert.equal(outbound.length, 1);
  await inbound('b', button('elegir_viaje_1'), '5215550000001');
  assert.equal(tables.Viajes[1][6], '');
  await inbound('c', button('confirmar_viaje'));
  assert.equal(tables.Viajes[1][6], 'si');
  await inbound('my-trips', button('mis_viajes'));
  assert.match(outbound.at(-1).interactive.body.text, /Últimos confirmados[\s\S]+#1/);
  await inbound('copy-window', text('REMISIONES'), '525550000999');
  await inbound('admin-window', text('Menú'), '525550000123');
  await inbound('d', { type: 'image', image: { id: '345' } });
  await inbound('e', text('REM-33'));
  failClear = true;
  await inbound('f', text('listo'));
  assert.equal(tables.Remisiones.length, 2);
  await inbound('g', text('listo'));
  assert.equal(tables.Remisiones.length, 2);
  for (let i = 0; i < 80 && !outbound.some(m => m.to === '525550000999' && m.image?.id === 'mock-upload'); i++) await new Promise(r => setTimeout(r, 10));
  assert.ok(outbound.some(m => m.to === '525550000123' && m.text?.body.includes('REM-33')));
  assert.ok(outbound.some(m => m.to === '525550000123' && m.image?.id === 'mock-upload'));
  assert.ok(outbound.some(m => m.to === '525550000999' && m.text?.body.includes('REM-33')));
  assert.ok(outbound.some(m => m.to === '525550000999' && m.image?.id === 'mock-upload'));
  const result = await (await call('/api/admin/remisiones', { headers: panel })).json();
  const photo = result.remisiones[0].fotos;
  assert.match(photo, /^regis_[a-f0-9]{64}$/);
  assert.equal((await call('/api/admin/foto?id=' + photo, { headers: panel })).headers.get('content-type'), 'image/jpeg');
  const newTrip = await call('/api/admin/viaje', {
    method: 'POST', headers: { ...panel, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fecha: '11/12', cliente: 'Cliente', destino: 'Irapuato', hora: '10:00', operador: 'Ana' }),
  });
  const created = await newTrip.json();
  assert.equal(created.ok, true);
  if (pilot) {
    assert.equal(created.avisoEnCola, true);
    const mutate = body => call('/api/admin/viaje/actualizar', {
      method: 'POST', headers: { ...panel, 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    const original = { fecha: '11/12', cliente: 'Cliente', destino: 'Irapuato', hora: '10:00', operador: 'Ana', folio: tables.Viajes.at(-1)[7] };
    const duplicate = [created.idx, '12/12', 'Otra', 'Otro', '12:00', 'Rafael', ''];
    tables.Viajes.splice(2, 0, duplicate);
    const cambios = { ...original, destino: 'León' };
    assert.equal((await mutate({ idx: created.idx, original, cambios })).status, 200);
    assert.equal(tables.Viajes[2][3], 'Otro');
    assert.equal(tables.Viajes.at(-1)[3], 'León');
    assert.equal((await mutate({ idx: created.idx, original: cambios, cancelar: true })).status, 200);
    assert.equal(tables.Viajes.at(-1)[8], 'cancelado');
  } else {
    assert.equal(outbound.at(-1).type, 'interactive');
  }

  await inbound('load-start', button('iniciar_carga'));
  for (const [i, value] of ['30/11', 'Patio', '120', '20'].entries()) await inbound('load-' + i, text(value));
  await inbound('load-save', button('carga_ok'));
  await inbound('load-save', button('carga_ok'));
  assert.equal(tables.Cargas.length, 2);
  assert.match(tables.Cargas[1][6], /^[a-f0-9-]{36}$/);

  await inbound('expense-start', button('iniciar_gastos'));
  const expenses = ['30/11', 'León', 'Cliente', '1', '600', '120', '30', '90', '0', '0', '0', 'ninguno'];
  for (const [i, value] of expenses.entries()) await inbound('expense-' + i, text(value));
  await inbound('expense-save', button('gastos_ok'));
  assert.equal(tables.Gastos.length, 2);
  assert.equal(tables.Gastos[1][14], 240);
  assert.equal(tables.Gastos[1][15], 360);

  await inbound('fuel-start', button('op_diesel'));
  await inbound('fuel-photo', { type: 'image', image: { id: '345' } });
  await inbound('fuel-go', text('listo'));
  await inbound('fuel-ticket', text('12345'));
  await inbound('fuel-date', button('dv_hoy'));
  await inbound('fuel-liters', text('160'));
  await inbound('fuel-mileage', text('123456'));
  await inbound('fuel-save', button('dv_ok'));
  assert.equal(tables.Diesel.length, 2);
  assert.match(tables.Diesel[1][9], /^regis_/);

  const admin = '525550000123';
  await inbound('admin-menu', text('Menú'), admin);
  assert.match(outbound.at(-1).interactive.body.text, /administración/);
  const count = tables.Viajes.length;
  await inbound('admin-start', button('admin_new'), admin);
  await inbound('admin-op', button('admin_operator_123456'), admin);
  for (const [i, value] of ['Cliente nuevo', 'León', '02/12/2026', '08:00'].entries()) {
    await inbound('admin-field-' + i, text(value), admin);
  }
  await inbound('operator-cannot-save', button('admin_save'));
  assert.equal(tables.Viajes.length, count);
  await inbound('admin-save', button('admin_save'), admin);
  await inbound('admin-save-again', button('admin_save'), admin);
  assert.equal(tables.Viajes.length, count + 1);
  assert.equal(tables.Viajes.at(-1)[5], 'Rafael');

  // Ana ya inició una ventana de atención con su mensaje anterior.

});

test('el seguimiento distingue entregas, cambios y cancelaciones sin reenviar el historial', async () => {
  const { startTripNotices, noticeForTrip } = require('./trip-notices');
  const timers = [];
  const originalSetInterval = global.setInterval;
  const data = {};
  const storage = {
    readState: async key => structuredClone(data[key]),
    writeState: async (key, value) => { data[key] = structuredClone(value); },
  };
  const history = { idx: '1', operador: 'Mary', destino: 'León', confirmado: '' };
  let trips = [history];
  const notices = [];
  global.setInterval = callback => { timers.push(callback); return { unref() {} }; };
  try {
    startTripNotices({
      storage, getViajes: async () => trips,
      getOperadores: async () => ({ 7: { chatId: '7', nombre: 'Mary' } }),
      whatsapp: {
        isLinked: () => true, checkTripTemplate: async () => {},
        assignment: async (_chat, trip, kind) => {
          notices.push([trip.id, kind]);
          return 'message-' + notices.length;
        },
      },
    });
  } finally { global.setInterval = originalSetInterval; }
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(notices, []);
  const trip = { idx: '2', operador: 'Mary', destino: 'Silao', confirmado: '' };
  trips = [history, trip];
  await timers[0]();
  await timers[0]();
  assert.deepEqual(notices, [['2', 'assigned']]);
  data['delivery-message-1'] = { status: 'delivered', at: 123 };
  assert.equal((await noticeForTrip(storage, data['trip-notices'], trip)).status, 'delivered');
  trip.destino = 'Irapuato';
  await timers[0]();
  trip.cancelado = true;
  await timers[0]();
  await timers[0]();
  assert.deepEqual(notices, [['2', 'assigned'], ['2', 'updated'], ['2', 'cancelled']]);
});
