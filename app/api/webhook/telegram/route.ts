import { NextResponse } from "next/server";
import {
  parseExpenseWithGemini,
  answerFinanceQuery,
  isQueryIntent,
  isReminderQuery,
} from "@/lib/gemini";
import {
  appendRow,
  deleteRow,
  readAll,
  monthSerial,
  readReminders,
  payReminder,
  unpayReminder,
  serialDate,
  Reminder,
} from "@/lib/sheets";
import { DONE, MONTHS } from "@/lib/categories";

const money = (v: number) =>
  v.toLocaleString("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function sendTelegram(
  token: string,
  chatId: number | string,
  textHtml: string,
  replyMarkup?: Record<string, unknown>
) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: textHtml,
        parse_mode: "HTML",
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      }),
    });
  } catch (e) {
    console.error("Error enviando mensaje a Telegram:", e);
  }
}

async function editTelegramMessage(
  token: string,
  chatId: number | string,
  messageId: number,
  textHtml: string
) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/editMessageText`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: messageId,
        text: textHtml,
        parse_mode: "HTML",
      }),
    });
  } catch (e) {
    console.error("Error editando mensaje en Telegram:", e);
  }
}

async function answerCallbackQuery(token: string, callbackQueryId: string, text?: string) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        callback_query_id: callbackQueryId,
        text,
      }),
    });
  } catch {}
}

async function sendChatAction(token: string, chatId: number | string, action: string = "typing") {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendChatAction`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, action }),
    });
  } catch {}
}

async function downloadTelegramFile(
  token: string,
  fileId: string
): Promise<{ base64: string; mimeType: string }> {
  const fileRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
  const fileData = await fileRes.json();
  if (!fileData.ok || !fileData.result?.file_path) {
    throw new Error("No se pudo obtener el archivo de Telegram.");
  }
  const filePath = fileData.result.file_path;
  const downloadRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  const arrayBuffer = await downloadRes.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString("base64");
  const ext = filePath.split(".").pop()?.toLowerCase();
  const mimeType =
    ext === "jpg" || ext === "jpeg"
      ? "image/jpeg"
      : ext === "png"
      ? "image/png"
      : "audio/ogg";
  return { base64, mimeType };
}

const DEFAULT_BOT_TOKEN = "9262451304:AAF03dpWTPKiy85ec7L1dpxNnRD0q3kmtUA";
const DEFAULT_ALLOWED_USER_ID = "642799854";

// Memoria caché para deduplicar reintentos de webhook de Telegram
const processedUpdates = new Set<number>();
const MAX_PROCESSED_CACHE = 1000;

function isDuplicateUpdate(updateId: number): boolean {
  if (processedUpdates.has(updateId)) {
    return true;
  }
  processedUpdates.add(updateId);
  if (processedUpdates.size > MAX_PROCESSED_CACHE) {
    const first = processedUpdates.values().next().value;
    if (first !== undefined) processedUpdates.delete(first);
  }
  return false;
}

// 1. Health check (GET)
export async function GET() {
  return NextResponse.json({ status: "Telegram webhook endpoint is active" });
}

// 2. Procesamiento de mensajes de Telegram (POST)
export async function POST(req: Request) {
  const token = process.env.TELEGRAM_BOT_TOKEN || DEFAULT_BOT_TOKEN;

  // Verificación opcional de secret token de Telegram
  const secretHeader = req.headers.get("x-telegram-bot-api-secret-token");
  const expectedSecret = process.env.TELEGRAM_SECRET_TOKEN;
  if (expectedSecret && secretHeader !== expectedSecret) {
    return new Response("Unauthorized", { status: 401 });
  }

  try {
    const update = await req.json();

    // Deduplicación de webhooks de Telegram para evitar que un reintento vuelva a registrar un gasto
    if (update?.update_id && isDuplicateUpdate(update.update_id)) {
      console.log(`Update ${update.update_id} ya procesado, ignorando reintento.`);
      return NextResponse.json({ ok: true });
    }

    // 2.1. Manejo de botones interactivos (Callback Queries, ej. [Deshacer])
    if (update?.callback_query) {
      const cb = update.callback_query;
      const cbUserId = cb.from?.id;
      const cbChatId = cb.message?.chat?.id;
      const cbMsgId = cb.message?.message_id;
      const data = String(cb.data || "");

      const allowedUser = process.env.ALLOWED_TELEGRAM_USER_ID || DEFAULT_ALLOWED_USER_ID;
      if (allowedUser && String(cbUserId) !== allowedUser) {
        await answerCallbackQuery(token, cb.id, "No tienes permiso para realizar esta acción.");
        return NextResponse.json({ ok: true });
      }

      if (data.startsWith("undo_")) {
        const parts = data.replace("undo_", "").split("_");
        const sheetRow = Number(parts[0]);
        const remRow = parts[1] ? Number(parts[1]) : null;

        if (sheetRow && sheetRow > 0) {
          await deleteRow(sheetRow);
          if (remRow && remRow > 0) {
            try {
              await unpayReminder(remRow);
            } catch (e) {
              console.error("Error restaurando recordatorio:", e);
            }
          }
          await answerCallbackQuery(token, cb.id, "Registro eliminado");
          if (cbChatId && cbMsgId) {
            const extraMsg = remRow
              ? `\n🔔 <i>El recordatorio fue restaurado a estado Pendiente.</i>`
              : "";
            await editTelegramMessage(
              token,
              cbChatId,
              cbMsgId,
              `🗑️ <b>Registro #${sheetRow} eliminado correctamente de Google Sheets.</b>${extraMsg}`
            );
          }
        }
      }
      return NextResponse.json({ ok: true });
    }

    const message = update?.message || update?.edited_message;
    if (!message) {
      return NextResponse.json({ ok: true });
    }

    const chatId = message.chat?.id;
    const userId = message.from?.id;
    const userName = message.from?.first_name || message.from?.username || "Usuario";

    if (!chatId) {
      return NextResponse.json({ ok: true });
    }

    // Validación de seguridad por ID de usuario
    const allowedUser = process.env.ALLOWED_TELEGRAM_USER_ID || DEFAULT_ALLOWED_USER_ID;
    if (allowedUser && String(userId) !== allowedUser) {
      await sendTelegram(token, chatId, "⛔ <b>Acceso denegado</b>: Este bot es privado.");
      return NextResponse.json({ ok: true });
    }

    const textTrimmed = (message.text || "").trim();

    // 2.2. Comando /start o /ayuda
    if (textTrimmed === "/start" || textTrimmed === "/ayuda" || textTrimmed === "/help") {
      const welcome =
        `👋 ¡Hola <b>${escapeHtml(userName)}</b>!\n\n` +
        `Soy tu asistente de finanzas personales conectado a Google Sheets 📊.\n\n` +
        `<b>¿Qué puedes hacer?</b>\n` +
        `• <b>Registrar gastos o ingresos:</b> Escribe o manda una nota de voz 🎙️:\n` +
        `  <i>«Gasté 15.000 en panadería con TC»</i>\n` +
        `  <i>«Pagué el recibo de la luz 120.000»</i> (liquida automáticamente el recordatorio)\n` +
        `  <i>«Me consignaron 2.500.000 de sueldo»</i>\n` +
        `• <b>Fotos de recibos o facturas 📸:</b> Tómale una foto a un recibo o tirilla de pago y la IA extraerá el total y concepto automáticamente.\n` +
        `• <b>Consultas de balance y gastos 🔍:</b>\n` +
        `  <i>«¿Cuánto he gastado este mes?»</i>\n` +
        `  <i>«¿Cuánto llevo en mercado en noviembre?»</i>\n` +
        `  <i>«¿Cómo voy este mes?»</i>\n` +
        `• <b>Recordatorios y recibos pendientes 📋:</b>\n` +
        `  Escribe <code>/recordatorios</code> o pregunta <i>«¿Qué recibos me faltan por pagar?»</i>\n` +
        `• <b>Deshacer y borrar 🗑️:</b>\n` +
        `  Usa el botón <b>[Deshacer]</b> debajo de cada registro, o escribe <code>/deshacer</code> o <code>/borrar [fila]</code>.`;
      await sendTelegram(token, chatId, welcome);
      return NextResponse.json({ ok: true });
    }

    // 2.3. Comando /deshacer (borra el último registro)
    if (textTrimmed === "/deshacer" || textTrimmed === "/undo") {
      sendChatAction(token, chatId, "typing");
      const { rows } = await readAll();
      if (rows.length === 0) {
        await sendTelegram(token, chatId, "No hay registros en la hoja para deshacer.");
        return NextResponse.json({ ok: true });
      }
      const last = rows[rows.length - 1];
      await deleteRow(last.row);
      const desc = String(last.values[4] || "Sin concepto");
      const detail = String(last.values[5] || "");
      const val = Number(last.values[6]) || 0;
      await sendTelegram(
        token,
        chatId,
        `🗑️ <b>Último registro eliminado (Fila #${last.row}):</b>\n\n` +
          `• <b>Concepto:</b> ${escapeHtml(desc)}\n` +
          `• <b>Detalle:</b> ${escapeHtml(detail)}\n` +
          `• <b>Valor:</b> ${escapeHtml(money(Math.abs(val)))}`
      );
      return NextResponse.json({ ok: true });
    }

    // 2.4. Comando /borrar <número_fila>
    if (textTrimmed.startsWith("/borrar") || textTrimmed.startsWith("/eliminar")) {
      const parts = textTrimmed.split(/\s+/);
      const rowNum = Number(parts[1]);
      if (!rowNum || isNaN(rowNum)) {
        await sendTelegram(
          token,
          chatId,
          "Por favor indica el número de fila a borrar, por ejemplo:\n<code>/borrar 452</code>"
        );
        return NextResponse.json({ ok: true });
      }
      await deleteRow(rowNum);
      await sendTelegram(
        token,
        chatId,
        `🗑️ <b>Fila #${rowNum} eliminada correctamente de Google Sheets.</b>`
      );
      return NextResponse.json({ ok: true });
    }

    // 2.5. Consultas de recordatorios / recibos pendientes (/recordatorios, ¿Qué recibos me faltan?)
    if (message.text && isReminderQuery(message.text)) {
      sendChatAction(token, chatId, "typing");
      const reminders = await readReminders();
      const now = new Date();
      const currentMonthIdx = now.getMonth();
      const currentYear = now.getFullYear();

      // Detectar si el usuario preguntó por un mes en particular (ej: diciembre)
      const tLower = message.text.toLowerCase();
      let targetMonthIdx = currentMonthIdx;
      let targetYear = currentYear;
      for (let i = 0; i < MONTHS.length; i++) {
        if (tLower.includes(MONTHS[i])) {
          targetMonthIdx = i;
          break;
        }
      }
      if (tLower.includes("próximo mes") || tLower.includes("proximo mes")) {
        targetMonthIdx = (currentMonthIdx + 1) % 12;
        if (targetMonthIdx === 0) targetYear++;
      }

      const pending = reminders.filter((r) => {
        if (r.estado.trim().toLowerCase() === "pagado") return false;
        const d = serialDate(r.mes);
        return d.getUTCMonth() === targetMonthIdx && d.getUTCFullYear() === targetYear;
      });

      const monthName = MONTHS[targetMonthIdx];
      if (pending.length === 0) {
        await sendTelegram(
          token,
          chatId,
          `🎉 <b>¡No tienes recordatorios pendientes para ${escapeHtml(monthName)} ${targetYear}!</b>\nTodos los recibos o pagos programados están al día.`
        );
        return NextResponse.json({ ok: true });
      }

      const iconForDesc = (desc: string) => {
        const d = desc.toLowerCase();
        if (d.includes("luz")) return "💡";
        if (d.includes("agua")) return "💧";
        if (d.includes("gas")) return "🔥";
        if (d.includes("movistar") || d.includes("internet")) return "📶";
        if (d.includes("claro") || d.includes("celular")) return "📱";
        if (d.includes("arriendo")) return "🏠";
        if (d.includes("crédito") || d.includes("credito") || d.includes("deuda")) return "🏦";
        if (d.includes("tarjeta")) return "💳";
        return "📌";
      };

      let totalEst = 0;
      const itemsList = pending
        .map((p) => {
          const est = Math.abs(p.estimado);
          totalEst += est;
          const icon = iconForDesc(p.desc);
          return `• ${icon} <b>${escapeHtml(p.desc)}:</b> Est. ${escapeHtml(money(est))}${
            p.detalle && p.detalle !== p.desc ? ` <i>(${escapeHtml(p.detalle)})</i>` : ""
          }`;
        })
        .join("\n");

      const responseText =
        `📋 <b>Recordatorios pendientes para ${escapeHtml(monthName)} ${targetYear}:</b>\n\n` +
        `${itemsList}\n\n` +
        `💰 <b>Total estimado pendiente:</b> ${escapeHtml(money(totalEst))}\n\n` +
        `<i>💡 Para pagarlo, solo escribe: «Pagué ${escapeHtml(pending[0].desc)} con TC» y quedará liquidado automáticamente.</i>`;

      await sendTelegram(token, chatId, responseText);
      return NextResponse.json({ ok: true });
    }

    // 2.6. Consultas de finanzas en lenguaje natural (¿Cuánto he gastado?, /resumen, etc.)
    if (message.text && isQueryIntent(message.text)) {
      sendChatAction(token, chatId, "typing");
      const { rows } = await readAll();
      const answer = await answerFinanceQuery(message.text, rows);
      await sendTelegram(token, chatId, answer);
      return NextResponse.json({ ok: true });
    }

    // 2.6. Procesar Registro (Texto, Nota de Voz o Foto de Recibo)
    let parsedResult;

    if (message.photo && message.photo.length > 0) {
      sendChatAction(token, chatId, "typing");
      const photo = message.photo[message.photo.length - 1];
      const file = await downloadTelegramFile(token, photo.file_id);
      parsedResult = await parseExpenseWithGemini({
        type: "image",
        imageBase64: file.base64,
        mimeType: file.mimeType,
        caption: message.caption,
      });
    } else if (message.voice || message.audio) {
      sendChatAction(token, chatId, "record_voice");
      const fileId = message.voice?.file_id || message.audio?.file_id;
      const file = await downloadTelegramFile(token, fileId);
      parsedResult = await parseExpenseWithGemini({
        type: "audio",
        audioBase64: file.base64,
        mimeType: file.mimeType,
      });
    } else if (message.text) {
      sendChatAction(token, chatId, "typing");
      parsedResult = await parseExpenseWithGemini(message.text);
    } else {
      await sendTelegram(
        token,
        chatId,
        "Por favor envíame un mensaje de texto, nota de voz o foto de recibo."
      );
      return NextResponse.json({ ok: true });
    }

    if (!parsedResult.amount || parsedResult.amount <= 0) {
      await sendTelegram(
        token,
        chatId,
        "⚠️ No pude identificar el monto del gasto o ingreso. Por favor incluye el valor, por ejemplo:\n<i>«Gasté 25.000 en el supermercado»</i>"
      );
      return NextResponse.json({ ok: true });
    }

    // Guardar en Google Sheets (Hoja activa)
    const monthIdx = MONTHS.indexOf(parsedResult.month);
    const mSerial = monthSerial(
      parsedResult.year,
      monthIdx >= 0 ? monthIdx : new Date().getMonth()
    );
    const val =
      parsedResult.concept === "Gastos"
        ? -Math.abs(parsedResult.amount)
        : Math.abs(parsedResult.amount);

    // Revisar si coincide con un recordatorio pendiente del mismo período
    let rowNumber: number;
    let linkedReminder: Reminder | null = null;

    try {
      const reminders = await readReminders();
      const targetMonthIdx = monthIdx >= 0 ? monthIdx : new Date().getMonth();
      const targetYear = parsedResult.year;

      const norm = (s: string) =>
        s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

      const userText = ((message.text || "") + " " + (parsedResult.detail || "") + " " + (parsedResult.desc || "")).toLowerCase();
      const userNorm = norm(userText);

      // Buscar si algún recordatorio pendiente hace match en descripción o detalle
      const match = reminders.find((r) => {
        if (r.estado.trim().toLowerCase() === "pagado") return false;
        const d = serialDate(r.mes);
        if (d.getUTCMonth() !== targetMonthIdx || d.getUTCFullYear() !== targetYear) {
          return false;
        }

        const rDesc = norm(r.desc);
        const rDet = norm(r.detalle);

        // Palabras clave o coincidencia directa
        const keywords = [rDesc, rDet].filter((k) => k.length > 2);
        return keywords.some((k) => userNorm.includes(k) || (k.includes("luz") && userNorm.includes("luz")) || (k.includes("gas") && userNorm.includes("gas")) || (k.includes("agua") && userNorm.includes("agua")));
      });

      if (match) {
        // Liquidar a través de payReminder para sincronizar 'Recordatorios' y '2026'
        rowNumber = await payReminder(match.row, parsedResult.amount, parsedResult.method);
        linkedReminder = match;
      } else {
        // Layout: [Año, Mes, Concepto, Sub, Desc, Detalles, Valor, Estado, Saldo, Medio]
        const cells = [
          parsedResult.year,
          mSerial,
          parsedResult.concept,
          "",
          parsedResult.desc,
          parsedResult.detail,
          val,
          DONE,
          "",
          parsedResult.method,
        ];
        rowNumber = await appendRow(cells);
      }
    } catch (e) {
      console.warn("Fallo vinculando recordatorio, guardando directamente:", e);
      const cells = [
        parsedResult.year,
        mSerial,
        parsedResult.concept,
        "",
        parsedResult.desc,
        parsedResult.detail,
        val,
        DONE,
        "",
        parsedResult.method,
      ];
      rowNumber = await appendRow(cells);
    }

    const linkedNote = linkedReminder
      ? `\n🔔 <i>¡Recordatorio de «${escapeHtml(linkedReminder.desc)}» marcado como Pagado!</i>`
      : "";

    const reply =
      `✅ <b>Registro guardado en Finanzas</b>${linkedNote}\n\n` +
      `💵 <b>Valor:</b> ${escapeHtml(money(parsedResult.amount))}\n` +
      `🏷️ <b>Concepto:</b> ${escapeHtml(linkedReminder ? linkedReminder.desc : parsedResult.desc)}\n` +
      `📝 <b>Detalles:</b> ${escapeHtml(linkedReminder ? linkedReminder.detalle : parsedResult.detail)}\n` +
      `💳 <b>Medio:</b> ${escapeHtml(parsedResult.method)}\n` +
      `📅 <b>Período:</b> ${escapeHtml(parsedResult.month)} ${parsedResult.year}\n` +
      `📌 <b>Fila en Sheets:</b> #${rowNumber}`;

    const callbackData = linkedReminder
      ? `undo_${rowNumber}_${linkedReminder.row}`
      : `undo_${rowNumber}`;

    const replyMarkup = {
      inline_keyboard: [
        [
          {
            text: "🗑️ Deshacer registro",
            callback_data: callbackData,
          },
        ],
      ],
    };

    await sendTelegram(token, chatId, reply, replyMarkup);

    return NextResponse.json({ ok: true, row: rowNumber });
  } catch (err) {
    console.error("Error en webhook de Telegram:", err);
    const msg = (err as Error).message || "Ocurrió un error inesperado";
    return NextResponse.json({ ok: true, error: msg });
  }
}
