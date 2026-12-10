/**
 * Google Apps Script — Sincronización automática de compras BBVA (TC) desde Gmail
 * con cruce automático de compras rechazadas / no exitosas.
 *
 * Cómo instalar:
 * 1. Abre https://script.google.com y abre tu proyecto "Finanzas".
 * 2. Reemplaza el código por este archivo y verifica APP_PASSWORD en la línea 16.
 * 3. Ejecuta `procesarComprasBBVA` una vez para probar.
 * 4. En "Activadores" (ícono de reloj) configura `procesarComprasBBVA` cada 5 minutos.
 */

const WEBHOOK_URL = "https://finance-sheets-app.vercel.app/api/webhook/ingest";
const APP_PASSWORD = "TU_APP_PASSWORD_AQUI"; // Misma clave que usas para abrir la app web
const LABEL_NAME = "Finanzas-Registrado";

// Solo procesa correos recibidos desde esta fecha (YYYY-MM-DD) para no duplicar compras anteriores
const START_DATE_ISO = "2026-12-09T00:00:00-05:00";

function procesarComprasBBVA() {
  if (!APP_PASSWORD || APP_PASSWORD === "TU_APP_PASSWORD_AQUI") {
    throw new Error("Falta configurar APP_PASSWORD en la línea 13 del script.");
  }

  const props = PropertiesService.getScriptProperties();
  const savedRaw = props.getProperty("PROCESSED_MSG_IDS");
  const processedList = savedRaw ? JSON.parse(savedRaw) : [];
  const processedSet = new Set(processedList);

  const startDate = new Date(START_DATE_ISO);
  const label = getOrCreateLabel_(LABEL_NAME);
  let changed = false;

  const markProcessed = (id) => {
    if (!processedSet.has(id)) {
      processedList.push(id);
      processedSet.add(id);
      changed = true;
    }
  };

  // 1. Recolectar correos recientes de compras rechazadas / no exitosas de BBVA
  const rejQuery = `from:bbva ("no fue exitosa" OR "no se te debitó" OR "rechazada" OR "declinada" OR "reversada") newer_than:7d`;
  const rejThreads = GmailApp.search(rejQuery, 0, 20);
  const rejections = [];

  for (const thread of rejThreads) {
    for (const msg of thread.getMessages()) {
      const msgDate = msg.getDate();
      if (msgDate < startDate) continue;
      const body = extractReadableBody_(msg);
      const parsed = parseBbvaFields_(body, true);
      if (!parsed || !parsed.amount) continue;
      rejections.push({
        msgId: msg.getId(),
        msgDate,
        subject: msg.getSubject() || "",
        from: msg.getFrom() || "",
        body,
        amount: parsed.amount,
        merchant: parsed.merchant,
        operationDate: parsed.operationDate,
        consumed: false,
        alreadyProcessed: processedSet.has(msg.getId()),
        thread,
      });
    }
  }
  Logger.log(`Rechazos BBVA detectados en ventana reciente: ${rejections.length}`);

  // 2. Buscar correos de "Compra Exitosa" de BBVA
  const query = `from:bbva subject:"Compra Exitosa" newer_than:7d`;
  const threads = GmailApp.search(query, 0, 20);
  Logger.log(`Hilos encontrados con "${query}": ${threads.length}`);

  for (const thread of threads) {
    const messages = thread.getMessages();
    let threadProcessedAny = false;

    for (const msg of messages) {
      const msgId = msg.getId();
      const msgDate = msg.getDate();
      const subject = msg.getSubject() || "";
      const from = msg.getFrom() || "";

      if (processedSet.has(msgId)) continue;
      if (msgDate < startDate) {
        Logger.log(`Omitido (anterior a START_DATE_ISO): ${msgId} (${msgDate})`);
        continue;
      }
      if (!subject.toLowerCase().includes("compra exitosa")) continue;

      const body = extractReadableBody_(msg);
      const parsed = parseBbvaFields_(body, false);

      // 2.1. Cruzar 1-a-1 contra rechazos (mismo monto, mismo comercio y fecha cercana ±24h)
      if (parsed && parsed.amount) {
        const matchedRej = rejections.find(
          (r) =>
            !r.consumed &&
            r.amount === parsed.amount &&
            merchantsMatch_(parsed.merchant, r.merchant) &&
            isCloseInTime_(msgDate, r.msgDate, parsed.operationDate, r.operationDate)
        );

        if (matchedRej) {
          matchedRej.consumed = true;
          markProcessed(msgId);
          markProcessed(matchedRej.msgId);
          threadProcessedAny = true;
          matchedRej.thread.addLabel(label);
          Logger.log(
            `Omitida (cruzada con rechazo BBVA ${matchedRej.msgId}): ${parsed.merchant} $${parsed.amount} (${parsed.operationDate || msgDate})`
          );
          continue;
        }
      }

      // 2.2. Enviar compra legítima al endpoint de Vercel
      const emailDate = Utilities.formatDate(msgDate, "America/Bogota", "yyyy-MM-dd");
      const payload = {
        source: "BBVA TC",
        from,
        subject,
        body,
        emailDate,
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
          markProcessed(msgId);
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

  // 3. Si llegó un rechazo nuevo cuya compra ya se había registrado en una ejecución anterior,
  // avisar al servidor para eliminar automáticamente esa fila de Google Sheets y notificar en Telegram.
  for (const rej of rejections) {
    if (rej.consumed || rej.alreadyProcessed) continue;

    try {
      const res = UrlFetchApp.fetch(WEBHOOK_URL, {
        method: "post",
        contentType: "application/json",
        headers: {
          "x-app-password": APP_PASSWORD,
        },
        payload: JSON.stringify({
          action: "reject",
          source: "BBVA TC",
          from: rej.from,
          subject: rej.subject,
          body: rej.body,
          emailDate: Utilities.formatDate(rej.msgDate, "America/Bogota", "yyyy-MM-dd"),
          externalId: `gmail_rej_${rej.msgId}`,
        }),
        muteHttpExceptions: true,
      });

      const code = res.getResponseCode();
      const text = res.getContentText();
      if (code >= 200 && code < 300) {
        markProcessed(rej.msgId);
        rej.thread.addLabel(label);
        Logger.log(`Rechazo procesado ${rej.msgId} ($${rej.amount} ${rej.merchant}): ${text}`);
      } else {
        Logger.log(`Error HTTP ${code} procesando rechazo ${rej.msgId}: ${text}`);
      }
    } catch (e) {
      Logger.log(`Excepción procesando rechazo ${rej.msgId}: ${e}`);
    }
  }

  if (changed) {
    const trimmed = processedList.slice(-500);
    props.setProperty("PROCESSED_MSG_IDS", JSON.stringify(trimmed));
  }
}

function getOrCreateLabel_(name) {
  return GmailApp.getUserLabelByName(name) || GmailApp.createLabel(name);
}

function extractReadableBody_(msg) {
  const plain = (msg.getPlainBody() || "").trim();
  if (plain && /valor\s*[*_]*\s*:/i.test(plain)) {
    return plain;
  }
  const html = msg.getBody() || "";
  return html
    .replace(/<(br|\/p|\/div|\/li|\/tr)\s*\/?>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/gi, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function parseMoneyAmount_(raw) {
  let cleaned = String(raw || "").replace(/[^\d.,]/g, "").trim();
  if (!cleaned) return 0;
  cleaned = cleaned.replace(/[.,]\d{2}$/, "");
  return Math.abs(Number(cleaned.replace(/[^\d]/g, "")) || 0);
}

function normalizeMerchant_(s) {
  return String(s || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseBbvaFields_(body, isRejection) {
  const valMatch = body.match(/Valor\s*[*_]*\s*:\s*[*_]*\s*\$?\s*([\d.,]+)/i);
  if (!valMatch) return null;
  const amount = parseMoneyAmount_(valMatch[1]);
  if (!amount) return null;

  let merchant = "";
  if (isRejection) {
    const mSentence = body.match(/Tu\s+compra\s+en\s+([^\n\r]+?)\s+[*_]*no\s+fue\s+exitosa/i);
    if (mSentence) merchant = mSentence[1];
  }
  if (!merchant) {
    const estMatch = body.match(/Establecimiento\s*[*_]*\s*:\s*[*_]*\s*([^\n\r]+)/i);
    if (estMatch) merchant = estMatch[1];
  }
  merchant = merchant
    .replace(/\s*(Valor|Hora|Fecha|Tarjeta)\s*[*_]*\s*:.*$/i, "")
    .replace(/^[*_\s]+|[*_\s]+$/g, "")
    .trim();

  let operationDate = "";
  const dateIso = body.match(
    /Fecha(?:\s+de\s+la\s+operaci[oó]n)?\s*[*_]*\s*:\s*[*_]*\s*(\d{4})-(\d{2})-(\d{2})/i
  );
  if (dateIso) {
    operationDate = `${dateIso[1]}-${dateIso[2]}-${dateIso[3]}`;
  }

  return { amount, merchant, operationDate };
}

function merchantsMatch_(a, b) {
  const na = normalizeMerchant_(a);
  const nb = normalizeMerchant_(b);
  if (!na || !nb) return true; // si un correo no trae comercio, dejamos decidir por monto + ventana de tiempo
  return na === nb || na.includes(nb) || nb.includes(na);
}

function isCloseInTime_(dateA, dateB, isoA, isoB) {
  if (isoA && isoB && isoA === isoB) return true;
  return Math.abs(dateA.getTime() - dateB.getTime()) <= 24 * 60 * 60 * 1000;
}
