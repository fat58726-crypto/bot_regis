'use strict';

const { createHmac, randomBytes } = require('node:crypto');

function dashboardDevice(app, { storage, equal, key, enrollment, expires, origin }) {
  const cookie = '__Host-regis-panel';
  const signature = value => createHmac('sha256', key).update(value).digest('base64url');
  let enrolling = false;

  app.get('/dashboard/acceso', (_req, res) => {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'",
    }).type('html').send('<!doctype html><meta charset="utf-8"><title>Acceso a Regis</title><p id="estado">Configurando el acceso en este navegador…</p><script>' +
      "const code = location.hash.slice(1); history.replaceState(null, '', location.pathname);" +
      "if (code) fetch(location.pathname, {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})}).then(r=>{if(r.ok) location.replace('/dashboard#viajes'); else document.getElementById('estado').textContent='La activación ya se usó o caducó.';}).catch(()=>document.getElementById('estado').textContent='No se pudo activar el navegador.');" +
      "else document.getElementById('estado').textContent='Escribe PANEL al bot de Regis desde el WhatsApp de administración y abre el enlace en este navegador.';" +
      '</script>');
  });

  app.post('/dashboard/acceso', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!req.is('application/json') || req.get('origin') !== origin ||
        typeof req.body?.code !== 'string' || req.body.code.length > 256 || enrolling) return res.sendStatus(403);
    enrolling = true;
    try {
      const code = req.body.code;
      const legacy = enrollment && Date.now() < expires && equal(code, enrollment);
      if (!legacy) {
        const ticket = await storage.readState('panel-ticket');
        if (!ticket || Date.now() >= ticket.until || !equal(signature(code), ticket.signature)) return res.sendStatus(403);
      }
      const lock = 'dashboard-enrollment-' + signature(code);
      if (await storage.readState(lock)) return res.sendStatus(403);
      const session = (Date.now() + 90 * 86_400_000) + '.' + randomBytes(24).toString('base64url');
      await storage.writeState(lock, true);
      res.cookie(cookie, session + '.' + signature(session), {
        secure: true, httpOnly: true, sameSite: 'strict', path: '/', maxAge: 90 * 86_400_000,
      }).sendStatus(204);
    } catch (error) {
      console.error('Activación del panel:', error.code || error.name);
      res.sendStatus(503);
    } finally {
      enrolling = false;
    }
  });

  return req => {
    const value = (req.get('cookie') || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    const parts = /^(\d{13}\.[A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
    return !!parts && Number(parts[1].split('.')[0]) > Date.now() && equal(parts[2], signature(parts[1]));
  };
}

module.exports = { dashboardDevice };
