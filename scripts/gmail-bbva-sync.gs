/**
 * Google Apps Script — Sincronización automática de compras BBVA (TC) desde Gmail
 *
 * Cómo instalar:
 * 1. Abre https://script.google.com y crea un "Nuevo proyecto".
 * 2. Pega todo este código y reemplaza APP_PASSWORD por la contraseña de tu app de Finanzas.
 * 3. Ejecuta una vez la función `procesarComprasBBVA` para aceptar los permisos de Gmail.
 * 4. En el menú izquierdo -> "Activadores" (ícono de reloj) -> "+ Añadir activador":
 *    - Función que se ejecutará: procesarComprasBBVA
 *    - Fuente del evento: Según tiempo
 *    - Tipo de activador: Temporizador por minutos -> Cada 5 minutos (o cada 1 minuto)
 */

const WEBHOOK_URL = "https://finance-sheets-app.vercel.app/api/webhook/ingest";
const APP_PASSWORD = "TU_APP_PASSWORD_AQUI"; // Misma clave que usas para abrir la app web
const LABEL_NAME = "Finanzas-Registrado";

// Solo procesa correos recibidos desde esta fecha (YYYY-MM-DD) para no duplicar compras anteriores
const START_DATE_ISO = "2026-12-09T00:00:00-05:00";

function procesarComprasBBVA() {
  if (!APP_PASSWORD || APP_PASSWORD === "TU_APP_PASSWORD_AQUI") {
    throw new Error("Falta configurar APP_PASSWORD en la línea 15 del script.");
  }

  const props = PropertiesService.getScriptProperties();
  const savedRaw = props.getProperty("PROCESSED_MSG_IDS");
  const processedList = savedRaw ? JSON.parse(savedRaw) : [];
  const processedSet = new Set(processedList);

  const startDate = new Date(START_DATE_ISO);
  const label = getOrCreateLabel_(LABEL_NAME);

  // Buscamos los correos recientes de BBVA (no excluimos por etiqueta de hilo porque Gmail
  // agrupa varias compras con asunto "Compra Exitosa" dentro del mismo hilo).
  const query = `from:bbva subject:"Compra Exitosa" newer_than:7d`;
  const threads = GmailApp.search(query, 0, 20);
  Logger.log(`Hilos encontrados con "${query}": ${threads.length}`);

  if (threads.length === 0) return;

  let changed = false;

  for (const thread of threads) {
    const messages = thread.getMessages();
    let threadProcessedAny = false;

    for (const msg of messages) {
      const msgId = msg.getId();
      const msgDate = msg.getDate();
      const subject = msg.getSubject() || "";
      const from = msg.getFrom() || "";

      if (processedSet.has(msgId)) {
        Logger.log(`Omitido (ya procesado): ${msgId} (${msgDate})`);
        continue;
      }
      if (msgDate < startDate) {
        Logger.log(`Omitido (anterior a START_DATE_ISO): ${msgId} (${msgDate})`);
        continue;
      }
      if (!subject.toLowerCase().includes("compra exitosa")) continue;

      const body = extractReadableBody_(msg);
      const payload = {
        source: "BBVA TC",
        from,
        subject,
        body,
        externalId: `gmail_${msgId}`,
        method: "Tarjeta de Crédito",
      };

      try {
        const res = UrlFetchApp.fetch(WEBHOOK_URL, {
          method: "post",
          contentType: "application/json",
          headers: {
            "x-app-password": APP_PASSWORD,
          },
          payload: JSON.stringify(payload),
          muteHttpExceptions: true,
        });

        const code = res.getResponseCode();
        const text = res.getContentText();
        if (code >= 200 && code < 300) {
          processedList.push(msgId);
          processedSet.add(msgId);
          changed = true;
          threadProcessedAny = true;
          Logger.log(`Registrado OK correo ${msgId} (${msgDate}): ${text}`);
        } else {
          Logger.log(`Error HTTP ${code} en correo ${msgId}: ${text}`);
        }
      } catch (e) {
        Logger.log(`Excepción enviando correo ${msgId}: ${e}`);
      }
    }

    if (threadProcessedAny) {
      thread.addLabel(label);
    }
  }

  if (changed) {
    // Guardar solo los últimos 500 IDs para mantener PropertiesService liviano
    const trimmed = processedList.slice(-500);
    props.setProperty("PROCESSED_MSG_IDS", JSON.stringify(trimmed));
  }
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function extractReadableBody_(msg) {
  const plain = (msg.getPlainBody() || "").trim();
  if (plain && /valor\s*:/i.test(plain) && /establecimiento\s*:/i.test(plain)) {
    return plain;
  }
  // Fallback: limpiar HTML preservando saltos de línea entre ítems
  const html = msg.getBody() || "";
  return html
    .replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}
