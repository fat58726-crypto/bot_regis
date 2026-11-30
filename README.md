# Bot de Transportes Regis

Bot en Node.js y Express para confirmar viajes y capturar remisiones, gastos, cargas y diésel. Usa Google Sheets y el mismo panel web para los registros de Telegram y WhatsApp.

## Railway

1. Prepara un entorno de pruebas con un bot de Telegram independiente, copias de las hojas y permisos para su cuenta de servicio. Los IDs de hojas se configuran con `BOT_SHEET_ID` y `DIESEL_SHEET_ID`; conservan los IDs históricos si se omiten.
2. Monta un volumen privado en `/data`, configura `BOT_DATA_DIR=/data` y conserva una réplica. El volumen guarda comprobantes y marcas de deduplicación. Respáldalo junto con las hojas y limita quién puede abrir el panel.
3. Configura `WEBHOOK_URL` con el origen HTTPS, `BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET` con un secreto nuevo de 24 a 256 caracteres alfanuméricos, guion o guion bajo, y `DASHBOARD_USERS` con un objeto JSON de usuarios y contraseñas individuales de al menos 16 caracteres. Sella las credenciales. El panel se abre en `/dashboard` y el navegador pide credenciales.
4. Configura el healthcheck de Railway en `/health`. Tras verificar el despliegue, comprueba en BotFather y Railway la rotación del token anterior si estuvo expuesto, y prueba el nuevo webhook /webhooks/telegram. El bot registra esa URL al arrancar. Usa el token de pruebas en entornos de ensayo para evitar reemplazar el webhook de producción.

## WhatsApp Cloud API

Configura estas variables en el entorno de prueba. Mantén los valores sensibles como secretos del servicio.

- `WHATSAPP_ENABLED=true` habilita el webhook y los avisos.
- `WHATSAPP_API_VERSION` identifica la versión Graph API de la aplicación Meta, con formato `vNN.N`.
- `WHATSAPP_PHONE_ID` es el identificador del número remitente en Meta. Usa el número de prueba para el piloto inicial.
- `WHATSAPP_TOKEN` autoriza el envío y la descarga de fotos. `WHATSAPP_APP_SECRET` valida las firmas. `WHATSAPP_VERIFY_TOKEN` es el secreto que elige Regis para verificar la URL.
- `WHATSAPP_OPERATORS` es un objeto JSON que vincula el ID del remitente, tal como llega desde Meta, con el ID del operador en la pestaña Operadores. Ejemplo ficticio `{"5215550000000":"123456789"}`. Los administradores conservan el panel y los comandos de Telegram.
- `WHATSAPP_TRIP_TEMPLATE` es el nombre de una plantilla aprobada para avisos de viaje. Configura cinco variables de texto en este orden: folio, destino, fecha, hora y cliente. Agrega un botón de respuesta rápida en la posición 0 con el texto «Confirmar viaje». Ajusta `WHATSAPP_TEMPLATE_LOCALE` si el idioma aprobado difiere de `es_MX`.
- `WHATSAPP_ONLY=true` dirige a los operadores vinculados de Telegram a WhatsApp. Durante el piloto puedes dejarlo desactivado. Vincular a un operador envía sus avisos de viaje a WhatsApp.

Registra `https://<dominio>/webhooks/whatsapp` en Meta y suscribe el campo `messages`. En una conversación iniciada por el operador, el bot muestra el menú al recibir «Hola» o «Menú». Después de reiniciar el servicio, el siguiente aviso puede usar la plantilla hasta recibir un mensaje del operador.

## Prueba y puesta en marcha

- Verifica que WhatsApp rechace firmas inválidas, que los números sin vínculo no operen el bot y que el panel pida credenciales.
- Asigna un viaje desde el panel. Confírmalo desde WhatsApp y envía una remisión con texto y foto. Verifica en el panel que ambos se puedan consultar.
- Prueba gastos, cargas y diésel con fotos. Prueba una falla en la lectura automática y termina por captura manual. Reenvía el mismo evento y comprueba que no se duplique el registro.
- Verifica una asignación iniciada por despacho fuera de la ventana de atención. Pasa a los operadores por grupos con `WHATSAPP_ONLY=true` cuando el piloto quede validado.
- Para volver a Telegram, configura `WHATSAPP_ENABLED=false` y conserva los datos y el volumen. Los comprobantes guardados siguen disponibles en el panel.
