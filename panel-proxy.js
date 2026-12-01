'use strict';

const panelOrigin = 'https://regis-whatsapp-prueba-production.up.railway.app';
const originalOrigin = 'https://botregis-production.up.railway.app';

function proxyPanel(req, res, next) {
  const path = req.path.toLowerCase().replace(/\/+$/, '');
  if (path === '/vista-admin.html') return res.redirect(302, '/dashboard');
  if (!/^\/(?:dashboard(?:\/acceso)?|api\/admin(?:\/[a-z-]+)*)$/.test(path)) return next();
  res.set({ 'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer' });
  if (!['GET', 'HEAD', 'POST'].includes(req.method)) return res.sendStatus(405);
  if (req.method === 'POST' && (req.get('origin') !== originalOrigin || !req.is('application/json'))) {
    return res.sendStatus(403);
  }

  const target = new URL(path, panelOrigin);
  for (const key of ['id', 'ref']) {
    if (typeof req.query[key] === 'string') target.searchParams.set(key, req.query[key]);
  }
  const options = {
    method: req.method,
    headers: { Cookie: req.get('cookie') || '' },
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
  };
  if (req.method === 'POST') {
    options.headers.Origin = panelOrigin;
    options.headers['Content-Type'] = 'application/json';
    options.body = JSON.stringify(req.body || {});
  }

  return fetch(target, options).then(async upstream => {
    for (const name of ['content-type', 'content-security-policy', 'x-content-type-options']) {
      const value = upstream.headers.get(name);
      if (value) res.set(name, value);
    }
    if (path === '/dashboard/acceso') {
      for (const value of upstream.headers.getSetCookie()) {
        if (value.startsWith('__Host-regis-panel=')) res.append('Set-Cookie', value);
      }
    }
    const location = upstream.headers.get('location');
    if (location) {
      const redirect = new URL(location, panelOrigin);
      if (redirect.origin !== panelOrigin) return res.sendStatus(502);
      res.set('Location', redirect.pathname + redirect.search + redirect.hash);
    }
    if ([204, 304].includes(upstream.status) || req.method === 'HEAD') return res.status(upstream.status).end();
    return res.status(upstream.status).send(Buffer.from(await upstream.arrayBuffer()));
  }).catch(error => {
    console.error('Panel Regis:', error.code || error.name);
    if (!res.headersSent) res.status(502).send('El panel no está disponible en este momento.');
  });
}

module.exports = { proxyPanel };
