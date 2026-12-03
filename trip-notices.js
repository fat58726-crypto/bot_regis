'use strict';

const { createHash } = require('node:crypto');
const normalize = value => String(value || '').trim().toLowerCase();
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const confirmed = trip => normalize(trip.confirmado) === 'si';

function findRecord(records, trip) {
  return Object.values(records).find(record => record.current &&
    record.trip?.idx === String(trip.idx) && normalize(record.trip?.operador) === normalize(trip.operador) &&
    (!trip.folio || !record.folio || trip.folio === record.folio));
}

async function noticeForTrip(storage, records, trip) {
  const record = findRecord(records, trip);
  if (!record) return null;
  const result = record.messageId && await storage.readState('delivery-' + record.messageId);
  return { status: result?.status || record.status, at: result?.at || record.at, kind: record.kind };
}

async function requestNoticeRetry(storage, trip) {
  const record = findRecord(await storage.readState('trip-notices') || {}, trip);
  if (!record?.messageId) return false;
  const result = await storage.readState('delivery-' + record.messageId);
  if (result?.status !== 'failed') return false;
  await storage.once('notice-retry-' + record.messageId, () => storage.writeState('retry-' + record.messageId, true));
  return true;
}

function startTripNotices({ storage, getViajes, getOperadores, whatsapp, recoveryFolio }) {
  let running = false;
  async function poll() {
    if (running) return;
    running = true;
    try {
      const [trips, operators] = await Promise.all([getViajes(), getOperadores()]);
      const saved = await storage.readState('trip-notices');
      const recoveryKey = recoveryFolio && 'trip-recovery-' + digest(recoveryFolio);
      const recovering = recoveryKey && !await storage.readState(recoveryKey);
      const records = Object.fromEntries(Object.entries(saved || {}).filter(([, item]) => item.trip));
      const current = new Set();
      const candidates = new Map();
      const ambiguous = new Set();
      const now = Date.now();

      for (const trip of trips) {
        if (!/^\d+$/.test(String(trip.idx)) || !normalize(trip.operador)) continue;
        const matches = Object.values(operators).filter(op => normalize(op.nombre) === normalize(trip.operador));
        if (matches.length !== 1 || !whatsapp.isLinked(matches[0].chatId)) continue;
        const chatId = String(matches[0].chatId);
        const key = digest([trip.folio || trip.idx, chatId]);
        if (candidates.has(key)) {
          ambiguous.add(key);
          continue;
        }
        candidates.set(key, { trip, chatId });
      }

      for (const [key, { trip, chatId }] of candidates) {
        current.add(key);
        if (ambiguous.has(key)) continue;
        const legacyKey = digest([trip.folio || [trip.idx, trip.fecha, trip.cliente, trip.destino], chatId]);
        const details = {
          idx: String(trip.idx), operador: trip.operador, destino: trip.destino || '',
          cliente: trip.cliente || '', fecha: trip.fecha || '', hora: trip.hora || 'Por confirmar',
        };
        const previous = records[key];
        const version = digest(details);
        const cancelled = trip.cancelado || false;
        if (cancelled && !previous) continue;
        const kind = cancelled ? 'cancelled' : previous?.current === false ? 'assigned'
          : previous && previous.version !== version ? 'updated' : previous?.kind || 'assigned';
        const changed = !previous || previous.kind !== kind || previous.version !== version || !previous.current;
        if (changed) {
          const baseline = recovering || (!previous && (!saved || !!saved[legacyKey]?.sent));
          records[key] = {
            chatId, trip: details, folio: trip.folio || '', kind, version, current: true, confirmed: !cancelled && confirmed(trip),
            status: baseline || (!previous && confirmed(trip)) ? 'historical' : 'pending',
            retry: 0, at: now,
          };
        } else {
          previous.confirmed = !cancelled && confirmed(trip);
        }
      }

      for (const [key, record] of Object.entries(records)) {
        if (current.has(key) || !record.current) continue;
        if (record.confirmed && !trips.some(trip => String(trip.idx) === record.trip.idx)) {
          delete records[key]; // Removal of completed history.
        } else if (record.kind === 'cancelled') {
          delete records[key];
        } else {
          records[key] = { ...record, current: false, kind: 'cancelled', status: 'pending', messageId: null, retry: 0, at: now };
        }
      }

      if (recovering) {
        for (const [key, record] of Object.entries(records)) {
          if (record.messageId || ambiguous.has(key) || !['pending', 'failed', 'historical'].includes(record.status)) continue;
          const requested = record.current && record.folio === recoveryFolio && !record.confirmed && record.kind !== 'cancelled';
          record.status = requested ? 'pending' : 'historical';
          record.retry = 0;
        }
      }
      if (JSON.stringify(records) !== JSON.stringify(saved)) await storage.writeState('trip-notices', records);
      if (recovering) await storage.writeState(recoveryKey, true);
      for (const [key, record] of Object.entries(records)) {
        if (ambiguous.has(key)) continue;
        if (record.status === 'sent' && record.messageId && await storage.readState('retry-' + record.messageId)) {
          record.status = 'pending';
          record.messageId = null;
          record.retry = 0;
        }
        if (!['pending', 'failed'].includes(record.status) || record.retry > now ||
            (record.confirmed && record.kind === 'assigned') || !whatsapp.isLinked(record.chatId)) continue;
        const trip = record.trip;
        try {
          const id = await whatsapp.assignment(record.chatId, {
            id: trip.idx, destination: trip.destino, date: trip.fecha, time: trip.hora, client: trip.cliente,
          }, record.kind);
          if (!id) continue; // Volver a evaluar si el operador abre su ventana de WhatsApp.
          record.messageId = id;
          record.status = 'sent';
          console.log('Meta aceptó el aviso del viaje #' + trip.idx);
        } catch (error) {
          record.status = 'failed';
          console.error('Aviso de viaje #' + trip.idx + ':', error.code || error.name);
        }
        record.at = Date.now();
        record.retry = record.at + 5 * 60_000;
        await storage.writeState('trip-notices', records);
      }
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

module.exports = { startTripNotices, noticeForTrip, requestNoticeRetry };
