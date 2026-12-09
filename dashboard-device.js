'use strict';

const { createHmac, randomBytes } = require('node:crypto');

function dashboardDevice(app, { storage, equal, key, enrollment, expires, origin }) {
  const cookie = '__Host-regis-panel';
  const signature = value => createHmac('sha256', key).update(value).digest('base64url');
  let enrolling = false;

  function page(res, title, body) {
    res.set({
      'Cache-Control': 'no-store',
      'Referrer-Policy': 'no-referrer',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    }).type('html').send('<!doctype html><html lang="es"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>' + title + ' · Regis</title><style>body{font:17px system-ui;max-width:32em;margin:12vh auto;padding:1.2em;color:#16364c}button,input{font:inherit;padding:.6em;margin:.3em 0}output{display:block;font: bold 1.4em monospace;margin:1em 0}label{display:block}</style><main><small>TRANSPORTES REGIS</small><h1>' + title + '</h1>' + body + '</main></html>');
  }

  app.get('/dashboard/vincular', (req, res) => {
    if (!authorized(req)) return res.redirect('/dashboard/acceso');
    page(res, 'Vincular otro equipo', `<p>Genera un código y escríbelo en el otro equipo al abrir el panel de Regis. Caduca en 10 minutos.</p>
      <button id="generar">Generar código</button><output id="codigo" aria-live="polite"></output><a href="/dashboard">Volver al panel</a>
      <script>document.getElementById('generar').onclick=async function(){
        this.disabled=true;
        try{const r=await fetch('/dashboard/vincular',{method:'POST',headers:{'Content-Type':'application/json'},body:'{}'});
        if(!r.ok)throw Error();document.getElementById('codigo').textContent=(await r.json()).code;}
        catch{document.getElementById('codigo').textContent='No se pudo generar el código. Vuelve a intentarlo.';}
        finally{this.disabled=false;}
      };</script>`);
  });

  app.post('/dashboard/vincular', async (req, res) => {
    res.set('Cache-Control', 'no-store');
    if (!authorized(req) || !req.is('application/json') || req.get('origin') !== origin) return res.sendStatus(403);
    try {
      const code = randomBytes(10).toString('hex').toUpperCase().match(/.{4}/g).join('-');
      await storage.writeState('panel-pairing-ticket', { signature: signature(code), until: Date.now() + 600000 });
      res.json({ code });
    } catch { res.sendStatus(503); }
  });

  app.get('/dashboard/acceso', (_req, res) => {
    page(res, 'Abrir el panel', `<p>En el equipo donde ya puedes entrar al panel, selecciona <b>Vincular otro equipo</b> y genera un código.</p>
      <form id="entrada"><label for="code">Código de vinculación</label><input id="code" autocomplete="off" autocapitalize="characters" required><button>Entrar</button></form>
      <p id="estado" role="status"></p><script>
      async function activate(code){try{const r=await fetch(location.pathname,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({code})});
        if(r.ok)location.replace('/dashboard#viajes');else document.getElementById('estado').textContent='Código inválido, usado o vencido. Genera otro en el equipo autorizado.';}
        catch{document.getElementById('estado').textContent='Revisa tu conexión e intenta de nuevo.';}}
      document.getElementById('entrada').onsubmit=e=>{e.preventDefault();const digits=document.getElementById('code').value.toUpperCase().replace(/[^A-F0-9]/g,'');
        activate((digits.match(/.{1,4}/g)||[]).join('-'));};
      const link=location.hash.slice(1);history.replaceState(null,'',location.pathname);if(link)activate(link);
      </script>`);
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
        const ticket = await storage.readState(/^(?:[A-F0-9]{4}-){4}[A-F0-9]{4}$/.test(code) ? 'panel-pairing-ticket' : 'panel-ticket');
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

  function authorized(req) {
    const value = (req.get('cookie') || '').split(';').map(part => part.trim())
      .find(part => part.startsWith(cookie + '='))?.slice(cookie.length + 1);
    const parts = /^(\d{13}\.[A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/.exec(value || '');
    return !!parts && Number(parts[1].split('.')[0]) > Date.now() && equal(parts[2], signature(parts[1]));
  }
  return authorized;
}

module.exports = { dashboardDevice };
