import { NextResponse } from "next/server";
import { parseExpensesWithGemini } from "@/lib/gemini";
import { appendRows, monthSerial, Cell } from "@/lib/sheets";
import { DONE, MONTHS } from "@/lib/categories";

// Formato de moneda COP
const money = (v: number) =>
  v.toLocaleString("es-CO", { style: "currency", currency: "COP", maximumFractionDigits: 0 });

// 1. Verificación del Webhook por Meta (GET)
export async function GET(req: Request) {
  const { searchParams } = new URL(req.url);
  const mode = searchParams.get("hub.mode");
  const token = searchParams.get("hub.verify_token");
  const challenge = searchParams.get("hub.challenge");

  const expectedToken = process.env.WHATSAPP_VERIFY_TOKEN || "finanzas_secret_token";

  if (mode === "subscribe" && token === expectedToken) {
    return new Response(challenge, { status: 200 });
  }
  return new Response("Forbidden", { status: 403 });
}

// 2. Recepción de mensajes de WhatsApp (POST)
export async function POST(req: Request) {
  try {
    const body = await req.json();

    const entry = body?.entry?.[0];
    const changes = entry?.changes?.[0];
    const value = changes?.value;
    const message = value?.messages?.[0];

    // Si no es un mensaje entrante (ej. acuse de recibo de entrega o lectura), respondemos 200 rápido a Meta
    if (!message) {
      return NextResponse.json({ ok: true });
    }

    const fromNumber = String(message.from || ""); // Número del remitente (ej: "573001234567")
    const phoneNumberId = value?.metadata?.phone_number_id;

    // Validación de seguridad opcional: permitir únicamente tu número de teléfono si está configurado
    const allowed = process.env.ALLOWED_PHONE_NUMBER;
    if (allowed && fromNumber !== allowed.replace(/\D/g, "")) {
      console.warn(`Mensaje de WhatsApp rechazado por número no autorizado: ${fromNumber}`);
      return NextResponse.json({ ok: true });
    }

    // Extraer texto del mensaje
    let userText = "";
    if (message.type === "text") {
      userText = message.text?.body || "";
    } else {
      await sendWhatsApp(
        phoneNumberId,
        fromNumber,
        "Por ahora solo puedo procesar mensajes de texto. Envíame un mensaje como:\n*«Gasté 15.000 en almuerzo con TC»*"
      );
      return NextResponse.json({ ok: true });
    }

    if (!userText.trim()) {
      return NextResponse.json({ ok: true });
    }

    // Interpretar con Gemini (soporta uno o varios movimientos, ignora rechazados)
    const results = (await parseExpensesWithGemini(userText)).filter((r) => !r.rejected);

    if (results.length === 0) {
      await sendWhatsApp(
        phoneNumberId,
        fromNumber,
        "⚠️ No pude identificar el valor del gasto o ingreso. Por favor incluye el monto, por ejemplo:\n*«Gasté 20.000 en supermercado»*"
      );
      return NextResponse.json({ ok: true });
    }

    // Guardar en Google Sheets (Hoja 2026) en una sola operación batch
    const batchCells: Cell[][] = results.map((result) => {
      const monthIdx = MONTHS.indexOf(result.month);
      const mSerial = monthSerial(result.year, monthIdx >= 0 ? monthIdx : new Date().getMonth());
      const val = result.concept === "Gastos" ? -Math.abs(result.amount) : Math.abs(result.amount);
      // Layout: [Año, Mes, Concepto, Sub(vacío), Desc, Detalles, Valor, Estado, Saldo(vacío), Medio]
      return [
        result.year,
        mSerial,
        result.concept,
        "",
        result.desc,
        result.detail,
        val,
        DONE,
        "",
        result.method,
      ];
    });

    const rowNumbers = await appendRows(batchCells);

    // Responder al usuario en WhatsApp con confirmación
    let reply = "";
    if (results.length === 1) {
      const result = results[0];
      reply =
        `✅ *Registro guardado en Finanzas*\n\n` +
        `💵 *Valor:* ${money(result.amount)}\n` +
        `🏷️ *Concepto:* ${result.desc}\n` +
        `📝 *Detalles:* ${result.detail}\n` +
        `💳 *Medio:* ${result.method}\n` +
        `📅 *Período:* ${result.month} ${result.year}\n` +
        `📌 *Fila en Sheets:* ${rowNumbers[0]}`;
    } else {
      const total = results.reduce((acc, r) => acc + r.amount, 0);
      const lines = results.map(
        (r, idx) =>
          `*${idx + 1}. ${money(r.amount)}* · ${r.desc}\n   📝 ${r.detail} · 💳 ${r.method} · 📌 #${rowNumbers[idx]}`
      );
      reply =
        `✅ *${results.length} registros guardados en Finanzas*\n\n` +
        `${lines.join("\n\n")}\n\n` +
        `💰 *Total:* ${money(total)}`;
    }

    await sendWhatsApp(phoneNumberId, fromNumber, reply);

    return NextResponse.json({ ok: true, rows: rowNumbers });
  } catch (err) {
    console.error("Error en webhook de WhatsApp:", err);
    return NextResponse.json({ ok: false, error: (err as Error).message }, { status: 200 });
  }
}

// Función auxiliar para enviar mensajes a WhatsApp usando la Cloud API de Meta
async function sendWhatsApp(phoneNumberId: string, to: string, text: string) {
  const token = process.env.WHATSAPP_TOKEN;
  if (!token || !phoneNumberId) {
    console.warn("Faltan credenciales de WhatsApp para responder (WHATSAPP_TOKEN o phoneNumberId)");
    return;
  }

  try {
    await fetch(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body: text },
      }),
    });
  } catch (e) {
    console.error("Error enviando respuesta por WhatsApp:", e);
  }
}
