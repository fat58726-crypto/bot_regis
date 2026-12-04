'use strict';

const cron = require('node-cron');

const timeZone = 'America/Mexico_City';
const localDate = new Intl.DateTimeFormat('en-CA', { timeZone, dateStyle: 'short' });

function startOperatorReminders({ storage, getOperadores, whatsapp }) {
  const schedule = (expression, kind) => cron.schedule(expression, async () => {
    const date = localDate.format(new Date());
    const totals = { accepted: 0, noWindow: 0, failed: 0 };
    try {
      const operators = await getOperadores();
      for (const { chatId } of Object.values(operators)) {
        if (!whatsapp.isLinked(chatId)) continue;
        try {
          await storage.once(`recordatorio:${date}:${kind}:${chatId}`, async () => {
            try {
              const id = await whatsapp.operatorReminder(chatId, kind === 'cierre');
              if (id) totals.accepted++;
              else totals.noWindow++;
            } catch (error) {
              totals.failed++;
              console.error('Recordatorio WhatsApp rechazado o sin confirmación:', kind, error.code || error.name);
            }
          });
        } catch (error) {
          console.error('Estado del recordatorio WhatsApp:', kind, error.code || error.name);
        }
      }
      console.log('Recordatorios WhatsApp:', kind, date, totals);
    } catch (error) {
      console.error('Recordatorios WhatsApp:', kind, error.code || error.name);
    }
  }, { timezone: timeZone });

  schedule('0 15 * * *', 'diario');
  schedule('30 10 * * 6', 'cierre');
}

module.exports = { startOperatorReminders };
