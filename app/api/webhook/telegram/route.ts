import { NextResponse } from "next/server";
import {
  parseExpensesWithGemini,
  ParsedExpense,
  answerFinanceQuery,
  isQueryIntent,
  isReminderQuery,
} from "@/lib/gemini";
import {
  appendRows,
  deleteRow,
  deleteRows,
  readAll,
  monthSerial,
  readReminders,
  payReminder,
  unpayReminder,
  serialDate,
  todayBogota,
  Reminder,
  Cell,
} from "@/lib/sheets";
import { DONE, MONTHS } from "@/lib/categories";

const money = (v: number) =>
  v.toLocaleString("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

function formatCellDate(v: Cell | undefined): string {
  if (v === undefined || v === null || v === "") return "";
  if (typeof v === "number") {
    const d = serialDate(v);
    return isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10);
  }
  return String(v).trim();
}

function daysBetweenIso(a: string, b: string): number | null {
  const da = Date.parse(`${a}T00:00:00Z`);
  const db = Date.parse(`${b}T00:00:00Z`);
  if (isNaN(da) || isNaN(db)) return null;
  return Math.abs(Math.round((da - db) / 86400000));
}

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

      if (data.startsWith("undobatch_")) {
        const tokens = data.replace("undobatch_", "").split(",").filter(Boolean);
        const sheetRows: number[] = [];
        const remRows: number[] = [];
        for (const tok of tokens) {
          const [sStr, rStr] = tok.split(":");
          const sNum = Number(sStr);
          const rNum = rStr ? Number(rStr) : 0;
          if (sNum > 0) sheetRows.push(sNum);
          if (rNum > 0) remRows.push(rNum);
        }

        if (sheetRows.length > 0) {
          await deleteRows(sheetRows);
          for (const remRow of remRows) {
            try {
              await unpayReminder(remRow);
            } catch (e) {
              console.error("Error restaurando recordatorio:", e);
            }
          }
          await answerCallbackQuery(token, cb.id, `${sheetRows.length} registros eliminados`);
          if (cbChatId && cbMsgId) {
            const extraMsg =
              remRows.length > 0
                ? `\n🔔 <i>Recordatorio(s) restaurado(s) a estado Pendiente.</i>`
                : "";
            const rowsText = sheetRows.map((r) => `#${r}`).join(", ");
            await editTelegramMessage(
              token,
              cbChatId,
              cbMsgId,
              `🗑️ <b>${sheetRows.length} registros eliminados correctamente de Google Sheets</b> (${rowsText}).${extraMsg}`
            );
          }
        }
      } else if (data.startsWith("undo_")) {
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
        `• <b>Fotos de recibos o capturas 📸:</b> Tómale foto a una factura o sube una captura con varias notificaciones (ej. Google Wallet) y se registrarán todos los movimientos automáticamente.\n` +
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

    // 2.7. Procesar Registro(s) (Texto, Nota de Voz o Foto de Recibo / Captura múltiple)
    let parsedList: ParsedExpense[] = [];

    if (message.photo && message.photo.length > 0) {
      sendChatAction(token, chatId, "typing");
      const photo = message.photo[message.photo.length - 1];
      const file = await downloadTelegramFile(token, photo.file_id);
      parsedList = await parseExpensesWithGemini({
        type: "image",
        imageBase64: file.base64,
        mimeType: file.mimeType,
        caption: message.caption,
      });
    } else if (message.voice || message.audio) {
      sendChatAction(token, chatId, "record_voice");
      const fileId = message.voice?.file_id || message.audio?.file_id;
      const file = await downloadTelegramFile(token, fileId);
      parsedList = await parseExpensesWithGemini({
        type: "audio",
        audioBase64: file.base64,
        mimeType: file.mimeType,
      });
    } else if (message.text) {
      sendChatAction(token, chatId, "typing");
      parsedList = await parseExpensesWithGemini(message.text);
    } else {
      await sendTelegram(
        token,
        chatId,
        "Por favor envíame un mensaje de texto, nota de voz o foto de recibo."
      );
      return NextResponse.json({ ok: true });
    }

    if (parsedList.length === 0) {
      await sendTelegram(
        token,
        chatId,
        "⚠️ No pude identificar el monto del gasto o ingreso. Por favor incluye el valor, por ejemplo:\n<i>«Gasté 25.000 en el supermercado»</i>"
      );
      return NextResponse.json({ ok: true });
    }

    // Separar transacciones rechazadas (se ignoran sin cancelar otras filas aprobadas del mismo comercio)
    const rejectedItems = parsedList.filter((item) => item.rejected);
    const approvedItems = parsedList.filter((item) => !item.rejected);

    const isPhoto = Boolean(message.photo && message.photo.length > 0);
    const rawUserText = message.text || message.caption || "";
    const looksLikeListImport =
      isPhoto ||
      parsedList.length > 1 ||
      /mastercard|visa|amex|wallet|••\s*\d{4}|rechazad[oa]/i.test(rawUserText);

    // Leer recordatorios (y filas existentes en paralelo si es lista/captura para validar duplicados)
    let reminders: Reminder[] = [];
    let existingRows: Array<{ row: number; values: Cell[] }> = [];
    try {
      const [rems, allData] = await Promise.all([
        readReminders().catch(() => [] as Reminder[]),
        looksLikeListImport
          ? readAll().catch(() => ({ headers: [], rows: [] as Array<{ row: number; values: Cell[] }> }))
          : Promise.resolve({ headers: [], rows: [] as Array<{ row: number; values: Cell[] }> }),
      ]);
      reminders = rems;
      existingRows = allData.rows;
    } catch (e) {
      console.warn("Error leyendo contexto previo en Telegram:", e);
    }

    const norm = (s: string) =>
      s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();

    // Filtrar duplicados 1-a-1 contra la hoja existente cuando se importa una lista o captura (ej. Google Wallet)
    type SkippedDuplicate = {
      item: ParsedExpense;
      existingRow: number;
      existingDetail: string;
    };
    const itemsToSave: ParsedExpense[] = [];
    const skippedDuplicates: SkippedDuplicate[] = [];
    const consumedExistingRows = new Set<number>();

    if (looksLikeListImport && existingRows.length > 0) {
      for (const item of approvedItems) {
        const itemMonthIdx = MONTHS.indexOf(item.month);
        const targetYear = item.year;
        const itemDetailNorm = norm(item.detail || "");
        const itemMethodNorm = norm(item.method || "");

        const candidates = existingRows.filter((r) => {
          if (consumedExistingRows.has(r.row)) return false;
          const rConcept = String(r.values[2] ?? "");
          if (rConcept !== item.concept) return false;
          const rVal = typeof r.values[6] === "number" ? Math.abs(r.values[6] as number) : 0;
          if (rVal !== item.amount) return false;

          const rMethodNorm = norm(String(r.values[9] ?? ""));
          if (rMethodNorm && itemMethodNorm && rMethodNorm !== itemMethodNorm) return false;

          if (typeof r.values[1] === "number" && itemMonthIdx >= 0) {
            const d = serialDate(r.values[1] as number);
            if (d.getUTCMonth() !== itemMonthIdx || d.getUTCFullYear() !== targetYear) {
              return false;
            }
          }

          // Si ambas filas tienen fecha exacta (columna L), solo son duplicado si están a ≤ 1 día
          const rowDate = formatCellDate(r.values[10]);
          if (item.date && rowDate) {
            const diff = daysBetweenIso(item.date, rowDate);
            if (diff !== null && diff > 1) return false;
          }

          return true;
        });

        // Priorizar coincidencia por comercio/detalle; si no, tomar coincidencia exacta de valor+mes+medio
        const exactMerchantMatch = candidates.find((r) => {
          const rDet = norm(String(r.values[5] ?? ""));
          const rDesc = norm(String(r.values[4] ?? ""));
          if (!itemDetailNorm) return false;
          return (
            (rDet && (rDet.includes(itemDetailNorm) || itemDetailNorm.includes(rDet))) ||
            (rDesc && (rDesc.includes(itemDetailNorm) || itemDetailNorm.includes(rDesc)))
          );
        });

        const matchedRow = exactMerchantMatch || candidates[0];
        if (matchedRow) {
          consumedExistingRows.add(matchedRow.row);
          const existingDetail =
            String(matchedRow.values[5] ?? "").trim() ||
            String(matchedRow.values[4] ?? "").trim() ||
            "Registro existente";
          skippedDuplicates.push({
            item,
            existingRow: matchedRow.row,
            existingDetail,
          });
        } else {
          itemsToSave.push(item);
        }
      }
    } else {
      itemsToSave.push(...approvedItems);
    }

    const buildSkippedFooter = () => {
      const blocks: string[] = [];
      if (skippedDuplicates.length > 0) {
        const dupLines = skippedDuplicates.map(
          (d) =>
            `• <b>${escapeHtml(money(d.item.amount))}</b> · ${escapeHtml(d.item.detail)} <i>(ya en Fila #${d.existingRow}: ${escapeHtml(d.existingDetail)})</i>`
        );
        blocks.push(
          `⏭️ <b>${skippedDuplicates.length} ${skippedDuplicates.length === 1 ? "duplicado omitido" : "duplicados omitidos"}:</b>\n${dupLines.join("\n")}`
        );
      }
      if (rejectedItems.length > 0) {
        const rejLines = rejectedItems.map(
          (r) => `• <b>${escapeHtml(money(r.amount))}</b> · ${escapeHtml(r.detail)}`
        );
        blocks.push(
          `🚫 <b>${rejectedItems.length} ${rejectedItems.length === 1 ? "rechazada ignorada" : "rechazadas ignoradas"}:</b>\n${rejLines.join("\n")}`
        );
      }
      return blocks.length > 0 ? `\n\n${blocks.join("\n\n")}` : "";
    };

    if (itemsToSave.length === 0) {
      await sendTelegram(
        token,
        chatId,
        `ℹ️ <b>No se agregaron registros nuevos</b>${buildSkippedFooter()}`
      );
      return NextResponse.json({
        ok: true,
        skippedDuplicates: skippedDuplicates.length,
        ignoredRejected: rejectedItems.length,
      });
    }

    type SavedEntry = {
      item: ParsedExpense;
      rowNumber: number;
      linkedReminder: Reminder | null;
      createdAt: string;
    };

    const savedResults: Array<SavedEntry | null> = new Array(itemsToSave.length).fill(null);
    const pendingBatch: Array<{ idx: number; item: ParsedExpense; cells: Cell[]; createdAt: string }> = [];
    const usedReminderRows = new Set<number>();

    const buildCells = (item: ParsedExpense, createdAt: string): Cell[] => {
      const monthIdx = MONTHS.indexOf(item.month);
      const mSerial = monthSerial(
        item.year,
        monthIdx >= 0 ? monthIdx : new Date().getMonth()
      );
      const val =
        item.concept === "Gastos"
          ? -Math.abs(item.amount)
          : Math.abs(item.amount);
      // Layout: [Año, Mes, Concepto, Sub, Desc, Detalles, Valor, Estado, Saldo, Medio, FechaRegistro]
      return [
        item.year,
        mSerial,
        item.concept,
        "",
        item.desc,
        item.detail,
        val,
        DONE,
        "",
        item.method,
        createdAt,
      ];
    };

    for (let i = 0; i < itemsToSave.length; i++) {
      const item = itemsToSave[i];
      const createdAt = item.date || todayBogota();
      const monthIdx = MONTHS.indexOf(item.month);
      const targetMonthIdx = monthIdx >= 0 ? monthIdx : new Date().getMonth();
      const targetYear = item.year;

      // Si es un solo movimiento, consideramos también el texto del usuario; si son varios, solo el detalle y concepto de cada ítem
      const matchText =
        itemsToSave.length === 1 && !looksLikeListImport
          ? `${message.text || ""} ${item.detail || ""} ${item.desc || ""}`
          : `${item.detail || ""} ${item.desc || ""}`;
      const userNorm = norm(matchText);

      const match = reminders.find((r) => {
        if (usedReminderRows.has(r.row)) return false;
        if (r.estado.trim().toLowerCase() === "pagado") return false;
        const d = serialDate(r.mes);
        if (d.getUTCMonth() !== targetMonthIdx || d.getUTCFullYear() !== targetYear) {
          return false;
        }
        const rDesc = norm(r.desc);
        const rDet = norm(r.detalle);
        const keywords = [rDesc, rDet].filter((k) => k.length > 2);
        return keywords.some(
          (k) =>
            userNorm.includes(k) ||
            (k.includes("luz") && userNorm.includes("luz")) ||
            (k.includes("gas") && userNorm.includes("gas")) ||
            (k.includes("agua") && userNorm.includes("agua"))
        );
      });

      if (match) {
        try {
          const rowNumber = await payReminder(match.row, item.amount, item.method, createdAt);
          usedReminderRows.add(match.row);
          savedResults[i] = { item, rowNumber, linkedReminder: match, createdAt };
          continue;
        } catch (e) {
          console.warn("Fallo vinculando recordatorio, guardando directamente:", e);
        }
      }

      pendingBatch.push({ idx: i, item, cells: buildCells(item, createdAt), createdAt });
    }

    // Guardar todos los movimientos restantes en una sola operación batch en Google Sheets
    if (pendingBatch.length > 0) {
      const assignedRows = await appendRows(pendingBatch.map((b) => b.cells));
      for (let j = 0; j < pendingBatch.length; j++) {
        const entry = pendingBatch[j];
        savedResults[entry.idx] = {
          item: entry.item,
          rowNumber: assignedRows[j],
          linkedReminder: null,
          createdAt: entry.createdAt,
        };
      }
    }

    const saved = savedResults.filter((x): x is SavedEntry => x !== null);
    const skippedFooter = buildSkippedFooter();

    if (saved.length === 1) {
      const { item, rowNumber, linkedReminder, createdAt } = saved[0];
      const linkedNote = linkedReminder
        ? `\n🔔 <i>¡Recordatorio de «${escapeHtml(linkedReminder.desc)}» marcado como Pagado!</i>`
        : "";

      const reply =
        `✅ <b>Registro guardado en Finanzas</b>${linkedNote}\n\n` +
        `💵 <b>Valor:</b> ${escapeHtml(money(item.amount))}\n` +
        `🏷️ <b>Concepto:</b> ${escapeHtml(linkedReminder ? linkedReminder.desc : item.desc)}\n` +
        `📝 <b>Detalles:</b> ${escapeHtml(linkedReminder ? linkedReminder.detalle : item.detail)}\n` +
        `💳 <b>Medio:</b> ${escapeHtml(item.method)}\n` +
        `📅 <b>Fecha:</b> ${escapeHtml(createdAt)} (${escapeHtml(item.month)} ${item.year})\n` +
        `📌 <b>Fila en Sheets:</b> #${rowNumber}` +
        skippedFooter;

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
    }

    // Múltiples registros guardados
    let totalAmount = 0;
    const samePeriod = saved.every(
      (s) => s.item.month === saved[0].item.month && s.item.year === saved[0].item.year
    );

    const lines = saved.map((s, idx) => {
      totalAmount += s.item.amount;
      const conceptLabel = s.linkedReminder ? s.linkedReminder.desc : s.item.desc;
      const detailLabel = s.linkedReminder ? s.linkedReminder.detalle : s.item.detail;
      const remTag = s.linkedReminder ? ` 🔔 <i>Recordatorio pagado</i>` : "";
      const dateTag = ` · 📅 ${escapeHtml(s.createdAt)}`;
      const signPrefix = s.item.concept === "Ingresos" ? "+ " : "";
      return (
        `<b>${idx + 1}. ${signPrefix}${escapeHtml(money(s.item.amount))}</b> · ${escapeHtml(conceptLabel)}${remTag}\n` +
        `   📝 ${escapeHtml(detailLabel)}\n` +
        `   💳 ${escapeHtml(s.item.method)}${dateTag} · 📌 #${s.rowNumber}`
      );
    });

    const periodLine = samePeriod
      ? `\n📅 <b>Período:</b> ${escapeHtml(saved[0].item.month)} ${saved[0].item.year}`
      : "";

    const reply =
      `✅ <b>${saved.length} registros guardados en Finanzas</b>\n\n` +
      `${lines.join("\n\n")}\n\n` +
      `💰 <b>Total:</b> ${escapeHtml(money(totalAmount))}` +
      `${periodLine}` +
      skippedFooter +
      `\n\n<i>💡 Para borrar uno individual usa /borrar [fila]</i>`;

    const batchPayload = saved
      .map((s) => (s.linkedReminder ? `${s.rowNumber}:${s.linkedReminder.row}` : `${s.rowNumber}`))
      .join(",");
    const batchCallback = `undobatch_${batchPayload}`;

    const replyMarkup =
      batchCallback.length <= 64
        ? {
            inline_keyboard: [
              [
                {
                  text: `🗑️ Deshacer los ${saved.length} registros`,
                  callback_data: batchCallback,
                },
              ],
            ],
          }
        : undefined;

    await sendTelegram(token, chatId, reply, replyMarkup);

    return NextResponse.json({ ok: true, rows: saved.map((s) => s.rowNumber) });
  } catch (err) {
    console.error("Error en webhook de Telegram:", err);
    const msg = (err as Error).message || "Ocurrió un error inesperado";
    return NextResponse.json({ ok: true, error: msg });
  }
}
