import { NextResponse } from "next/server";
import { parseExpenseWithGemini } from "@/lib/gemini";
import { appendRow, monthSerial } from "@/lib/sheets";
import { DONE, MONTHS } from "@/lib/categories";

const money = (v: number) =>
  v.toLocaleString("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

function escapeHtml(str: string): string {
  return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

async function sendTelegram(token: string, chatId: number | string, textHtml: string) {
  try {
    await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text: textHtml,
        parse_mode: "HTML",
      }),
    });
  } catch (e) {
    console.error("Error enviando mensaje a Telegram:", e);
  }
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

async function downloadTelegramAudio(
  token: string,
  fileId: string
): Promise<{ base64: string; mimeType: string }> {
  const fileRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
  const fileData = await fileRes.json();
  if (!fileData.ok || !fileData.result?.file_path) {
    throw new Error("No se pudo obtener el archivo de voz de Telegram.");
  }
  const filePath = fileData.result.file_path;
  const downloadRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  const arrayBuffer = await downloadRes.arrayBuffer();
  const base64 = Buffer.from(arrayBuffer).toString("base64");
  return { base64, mimeType: "audio/ogg" };
}

// 1. Health check (GET)
export async function GET() {
  return NextResponse.json({ status: "Telegram webhook endpoint is active" });
}

// 2. Procesamiento de mensajes de Telegram (POST)
export async function POST(req: Request) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  if (!token) {
    console.error("Falta TELEGRAM_BOT_TOKEN en variables de entorno.");
    return NextResponse.json({ ok: false, error: "Missing bot token" }, { status: 500 });
  }

  // Verificación opcional de secret token de Telegram
  const secretHeader = req.headers.get("x-telegram-bot-api-secret-token");
  const expectedSecret = process.env.TELEGRAM_SECRET_TOKEN;
  if (expectedSecret && secretHeader !== expectedSecret) {
    return new Response("Unauthorized", { status: 401 });
  }

  let chatId: number | string | undefined;

  try {
    const update = await req.json();
    const message = update?.message || update?.edited_message;

    if (!message) {
      return NextResponse.json({ ok: true });
    }

    chatId = message.chat?.id;
    const userId = message.from?.id;
    const userName = message.from?.first_name || message.from?.username || "Usuario";

    if (!chatId) {
      return NextResponse.json({ ok: true });
    }

    // Validación de seguridad opcional por ID de usuario de Telegram
    const allowedUser = process.env.ALLOWED_TELEGRAM_USER_ID;
    if (allowedUser && String(userId) !== allowedUser) {
      await sendTelegram(token, chatId, "⛔ <b>Acceso denegado</b>: Este bot es privado.");
      return NextResponse.json({ ok: true });
    }

    // Comando /start o /ayuda
    if (message.text === "/start" || message.text === "/ayuda" || message.text === "/help") {
      const welcome =
        `👋 ¡Hola <b>${escapeHtml(userName)}</b>!\n\n` +
        `Soy tu asistente de finanzas personales. Puedes registrar gastos o ingresos escribiéndome o enviándome una <b>nota de voz</b> 🎙️:\n\n` +
        `• <i>«Gasté 5.000 en panadería con TC»</i>\n` +
        `• <i>«Pagué 45.000 de gasolina en efectivo»</i>\n` +
        `• <i>«Me consignaron 1.500.000 de sueldo»</i>\n\n` +
        `Lo clasificaré automáticamente y lo guardaré en tu hoja de Google Sheets 📊.\n\n` +
        `ℹ️ <i>Tu ID de Telegram es:</i> <code>${userId}</code> (puedes agregarlo en Vercel como <code>ALLOWED_TELEGRAM_USER_ID</code> para asegurar tu bot).`;
      await sendTelegram(token, chatId, welcome);
      return NextResponse.json({ ok: true });
    }

    let parsedResult;

    if (message.voice || message.audio) {
      await sendChatAction(token, chatId, "record_voice");
      const fileId = message.voice?.file_id || message.audio?.file_id;
      const audio = await downloadTelegramAudio(token, fileId);
      parsedResult = await parseExpenseWithGemini({
        type: "audio",
        audioBase64: audio.base64,
        mimeType: message.voice?.mime_type || "audio/ogg",
      });
    } else if (message.text) {
      await sendChatAction(token, chatId, "typing");
      parsedResult = await parseExpenseWithGemini(message.text);
    } else {
      await sendTelegram(
        token,
        chatId,
        "Por favor envíame un mensaje de texto o una nota de voz con el detalle del gasto o ingreso."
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

    const rowNumber = await appendRow(cells);

    const reply =
      `✅ <b>Registro guardado en Finanzas</b>\n\n` +
      `💵 <b>Valor:</b> ${escapeHtml(money(parsedResult.amount))}\n` +
      `🏷️ <b>Concepto:</b> ${escapeHtml(parsedResult.desc)}\n` +
      `📝 <b>Detalles:</b> ${escapeHtml(parsedResult.detail)}\n` +
      `💳 <b>Medio:</b> ${escapeHtml(parsedResult.method)}\n` +
      `📅 <b>Período:</b> ${escapeHtml(parsedResult.month)} ${parsedResult.year}\n` +
      `📌 <b>Fila en Sheets:</b> #${rowNumber}`;

    await sendTelegram(token, chatId, reply);

    return NextResponse.json({ ok: true, row: rowNumber });
  } catch (err) {
    console.error("Error en webhook de Telegram:", err);
    const msg = (err as Error).message || "Ocurrió un error inesperado";
    if (chatId) {
      await sendTelegram(
        token,
        chatId,
        `⚠️ <b>Error procesando registro:</b>\n<code>${escapeHtml(msg)}</code>`
      );
    }
    return NextResponse.json({ ok: true, error: msg });
  }
}
