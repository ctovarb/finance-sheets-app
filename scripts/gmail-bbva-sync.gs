/**
 * Google Apps Script — Sincronización automática de compras BBVA (TC) desde Gmail
 * con cruce automático de compras rechazadas / no exitosas.
 *
 * Cómo instalar:
 * 1. Abre https://script.google.com y abre tu proyecto "Finanzas".
 * 2. Reemplaza el código por este archivo y verifica APP_PASSWORD en la línea 13.
 * 3. Ejecuta `procesarComprasBBVA` una vez para probar.
 * 4. En "Activadores" (ícono de reloj) configura `procesarComprasBBVA` cada 10 o 15 minutos.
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

  // Evita que dos ejecuciones se solapen si Google tarda más de lo normal
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(5000)) {
    Logger.log("Otra ejecución sigue en curso; se omite esta corrida.");
    return;
  }

  const props = PropertiesService.getScriptProperties();
  try {
    runSync_(props);
    if (Number(props.getProperty("CONSECUTIVE_ERRORS") || "0") > 0) {
      props.setProperty("CONSECUTIVE_ERRORS", "0");
    }
  } catch (err) {
    const prev = Number(props.getProperty("CONSECUTIVE_ERRORS") || "0");
    const next = prev + 1;
    props.setProperty("CONSECUTIVE_ERRORS", String(next));
    Logger.log(`Error transitorio (#${next}): ${err && err.message ? err.message : err}`);
    // Solo falla el activador (y dispara correo de alerta) si falla 3 veces seguidas
    if (next >= 3) {
      throw err;
    }
  } finally {
    lock.releaseLock();
  }
}

function runSync_(props) {
  const savedRaw = props.getProperty("PROCESSED_MSG_IDS");
  const processedList = savedRaw ? JSON.parse(savedRaw) : [];
  const processedSet = new Set(processedList);

  const startDate = new Date(START_DATE_ISO);
  let label = null;
  const getLabel = () => {
    if (!label) label = getOrCreateLabel_(LABEL_NAME);
    return label;
  };
  let changed = false;

  const markProcessed = (id) => {
    if (!processedSet.has(id)) {
      processedList.push(id);
      processedSet.add(id);
      changed = true;
    }
  };

  // 1. Buscar primero compras nuevas sin leer cuerpos de correos ya procesados
  const query = `from:bbva subject:"Compra Exitosa" newer_than:7d`;
  const threads = GmailApp.search(query, 0, 15);
  const newPurchases = [];

  for (const thread of threads) {
    for (const msg of thread.getMessages()) {
      const msgId = msg.getId();
      if (processedSet.has(msgId)) continue;
      const msgDate = msg.getDate();
      if (msgDate < startDate) continue;
      const subject = msg.getSubject() || "";
      if (!subject.toLowerCase().includes("compra exitosa")) continue;
      newPurchases.push({ thread, msg, msgId, msgDate, subject });
    }
  }

  // 2. Recolectar correos recientes de compras rechazadas / no exitosas de BBVA
  //    Si no hay compras nuevas, ignoramos por completo los rechazos ya procesados sin leer su cuerpo.
  const rejQuery = `from:bbva ("no fue exitosa" OR "no se te debitó" OR "rechazada" OR "declinada" OR "reversada") newer_than:7d`;
  const rejThreads = GmailApp.search(rejQuery, 0, 15);
  const rejections = [];

  for (const thread of rejThreads) {
    for (const msg of thread.getMessages()) {
      const msgId = msg.getId();
      const alreadyProcessed = processedSet.has(msgId);
      if (alreadyProcessed && newPurchases.length === 0) continue;

      const msgDate = msg.getDate();
      if (msgDate < startDate) continue;
      const body = extractReadableBody_(msg);
      const parsed = parseBbvaFields_(body, true);
      if (!parsed || !parsed.amount) continue;
      rejections.push({
        msgId,
        msgDate,
        subject: msg.getSubject() || "",
        from: msg.getFrom() || "",
        body,
        amount: parsed.amount,
        merchant: parsed.merchant,
        operationDate: parsed.operationDate,
        consumed: false,
        alreadyProcessed,
        thread,
      });
    }
  }

  if (newPurchases.length === 0 && rejections.every((r) => r.alreadyProcessed)) {
    return;
  }

  Logger.log(
    `Compras nuevas: ${newPurchases.length} | Rechazos relevantes: ${rejections.length}`
  );

  // 3. Procesar compras nuevas
  const threadsToLabel = new Set();
  for (const item of newPurchases) {
    const { thread, msg, msgId, msgDate, subject } = item;
    const from = msg.getFrom() || "";
    const body = extractReadableBody_(msg);
    const parsed = parseBbvaFields_(body, false);

    // 3.1. Cruzar 1-a-1 contra rechazos (mismo monto, mismo comercio y fecha cercana ±24h)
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
        threadsToLabel.add(thread);
        threadsToLabel.add(matchedRej.thread);
        Logger.log(
          `Omitida (cruzada con rechazo BBVA ${matchedRej.msgId}): ${parsed.merchant} $${parsed.amount} (${parsed.operationDate || msgDate})`
        );
        continue;
      }
    }

    // 3.2. Enviar compra legítima al endpoint de Vercel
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
        threadsToLabel.add(thread);
        Logger.log(`Registrado OK correo ${msgId} (${msgDate}): ${text}`);
      } else {
        Logger.log(`Error HTTP ${code} en correo ${msgId}: ${text}`);
      }
    } catch (e) {
      Logger.log(`Excepción enviando correo ${msgId}: ${e}`);
    }
  }

  for (const t of threadsToLabel) {
    t.addLabel(getLabel());
  }

  // 4. Si llegó un rechazo nuevo cuya compra ya se había registrado en una ejecución anterior,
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
        rej.thread.addLabel(getLabel());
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
