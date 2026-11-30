'use strict';

const { createHash } = require('node:crypto');

function startTripNotices({ storage, getViajes, getOperadores, whatsapp }) {
  let running = false;
  const normalize = name => String(name || '').trim().toLowerCase();

  async function poll() {
    if (running) return;
    running = true;
    try {
      const [trips, operators] = await Promise.all([getViajes(), getOperadores()]);
      const saved = await storage.readState('trip-notices');
      const active = {};
      for (const trip of trips) {
        if (!/^\d+$/.test(String(trip.idx)) || normalize(trip.confirmado) === 'si' || !normalize(trip.operador)) continue;
        const matches = Object.values(operators).filter(op => normalize(op.nombre) === normalize(trip.operador));
        if (matches.length !== 1 || !whatsapp.isLinked(matches[0].chatId)) continue;
        const { chatId } = matches[0];
        const key = createHash('sha256').update(JSON.stringify([
          trip.folio || [trip.idx, trip.fecha, trip.cliente, trip.destino], String(chatId),
        ])).digest('hex');
        active[key] = saved?.[key] || { sent: !saved, retry: 0 };
        if (active[key].sent || active[key].retry > Date.now()) continue;
        try {
          active[key].sent = await whatsapp.assignment(chatId, {
            id: String(trip.idx), destination: trip.destino,
            date: trip.fecha, time: trip.hora || 'Por confirmar', client: trip.cliente,
          });
          if (active[key].sent) console.log('Meta aceptó el aviso del viaje #' + trip.idx);
        } catch (error) {
          console.error('Aviso de viaje #' + trip.idx + ':', error.code || error.name);
        }
        active[key].retry = Date.now() + 5 * 60_000;
        // Record accepted sends before processing another assignment.
        await storage.writeState('trip-notices', { ...saved, ...active });
      }
      if (JSON.stringify(active) !== JSON.stringify(saved)) await storage.writeState('trip-notices', active);
      if (!saved) console.log('Avisos de viaje: registro inicial preparado');
    } catch (error) {
      console.error('Revisión de avisos de viaje:', error.code || error.name);
    } finally {
      running = false;
    }
  }

  void poll();
  setInterval(poll, 45_000).unref();
  const refreshTemplate = () => whatsapp.checkTripTemplate().catch(error => console.error('Plantilla de aviso de viaje:', error.message));
  void refreshTemplate();
  setInterval(refreshTemplate, 10 * 60_000).unref();
}

module.exports = { startTripNotices };
