import { NextResponse } from "next/server";
import { parseExpensesWithGemini, ParsedExpense } from "@/lib/gemini";
import {
  appendRows,
  deleteRow,
  readAll,
  monthSerial,
  readReminders,
  payReminder,
  serialDate,
  todayBogota,
  Reminder,
  Cell,
} from "@/lib/sheets";
import { DONE, MONTHS, PAYMENT_METHODS } from "@/lib/categories";

const DEFAULT_BOT_TOKEN = "9262451304:AAF03dpWTPKiy85ec7L1dpxNnRD0q3kmtUA";
const DEFAULT_ALLOWED_USER_ID = "642799854";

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
    console.error("Error enviando notificación a Telegram:", e);
  }
}

// Caché en memoria para evitar duplicados recientes (por ID de correo, Ref o notificación repetida)
const processedKeys = new Map<string, number>();
const DEDUP_WINDOW_MS = 1000 * 60 * 10; // 10 minutos

function isDuplicate(key: string): boolean {
  const now = Date.now();
  // Limpiar claves viejas
  for (const [k, ts] of processedKeys.entries()) {
    if (now - ts > DEDUP_WINDOW_MS) processedKeys.delete(k);
  }
  if (processedKeys.has(key)) return true;
  processedKeys.set(key, now);
  return false;
}

/** Convierte valores tipo "$385,000.00", "$94.430", "385.000,00" a entero COP. */
function parseMoneyAmount(raw: string): number {
  let cleaned = raw.replace(/[^\d.,]/g, "").trim();
  if (!cleaned) return 0;
  // Quitar decimales al final (.00 o ,00)
  cleaned = cleaned.replace(/[.,]\d{2}$/, "");
  const digits = cleaned.replace(/[^\d]/g, "");
  return Math.abs(Number(digits) || 0);
}

type BbvaParsed = {
  amount: number;
  detail: string;
  month: string;
  year: number;
  operationDate?: string;
  card?: string;
};

function parseIsoDateParts(iso: string): { month: string; year: number; iso: string } | null {
  const m = String(iso || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const monthIdx = Number(m[2]) - 1;
  if (y < 2020 || monthIdx < 0 || monthIdx > 11) return null;
  return { month: MONTHS[monthIdx], year: y, iso: `${m[1]}-${m[2]}-${m[3]}` };
}

function extractBbvaDate(
  body: string,
  fallbackIso?: string
): { month: string; year: number; operationDate?: string } {
  // Base en zona horaria de Colombia (nunca UTC del servidor Vercel)
  const bogotaFallback = parseIsoDateParts(fallbackIso || "") || parseIsoDateParts(todayBogota())!;
  let month = bogotaFallback.month;
  let year = bogotaFallback.year;
  let operationDate: string | undefined = parseIsoDateParts(fallbackIso || "")?.iso;

  const dateIso = body.match(
    /Fecha(?:\s+de\s+la\s+operaci[oó]n)?\s*[*_]*\s*:\s*[*_]*\s*(\d{4})-(\d{2})-(\d{2})/i
  );
  const dateLatam = body.match(
    /Fecha(?:\s+de\s+la\s+operaci[oó]n)?\s*[*_]*\s*:\s*[*_]*\s*(\d{2})[\/-](\d{2})[\/-](\d{4})/i
  );

  if (dateIso) {
    const p = parseIsoDateParts(`${dateIso[1]}-${dateIso[2]}-${dateIso[3]}`);
    if (p) {
      year = p.year;
      month = p.month;
      operationDate = p.iso;
    }
  } else if (dateLatam) {
    const p = parseIsoDateParts(`${dateLatam[3]}-${dateLatam[2]}-${dateLatam[1]}`);
    if (p) {
      year = p.year;
      month = p.month;
      operationDate = p.iso;
    }
  }

  return { month, year, operationDate };
}

function isBbvaRejection(subject: string, body: string): boolean {
  const text = `${subject}\n${body}`;
  return /no\s+fue\s+exitosa|no\s+se\s+te\s+debit[oó]|compra\s+rechazada|transacci[oó]n\s+rechazada|operaci[oó]n\s+rechazada|declinada|reversada/i.test(
    text
  );
}

/** Extrae los datos de un correo de compra rechazada / no exitosa de BBVA. */
function parseBbvaRejection(body: string, fallbackIso?: string): BbvaParsed | null {
  const valMatch = body.match(/Valor\s*[*_]*\s*:\s*[*_]*\s*\$?\s*([\d.,]+)/i);
  if (!valMatch) return null;
  const amount = parseMoneyAmount(valMatch[1]);
  if (amount <= 0) return null;

  const merchantFromSentence = body.match(
    /Tu\s+compra\s+en\s+([^\n\r]+?)\s+[*_]*no\s+fue\s+exitosa/i
  );
  const merchantFromField = body.match(/Establecimiento\s*[*_]*\s*:\s*[*_]*\s*([^\n\r]+)/i);

  const rawDetail = merchantFromSentence?.[1] || merchantFromField?.[1] || "";
  const detail = rawDetail
    .replace(/\s*(Valor|Hora|Fecha|Tarjeta)\s*[*_]*\s*:.*$/i, "")
    .replace(/^[*_\s]+|[*_\s]+$/g, "")
    .trim();

  const { month, year, operationDate } = extractBbvaDate(body, fallbackIso);
  const cardMatch = body.match(/Tarjeta\s+terminada\s+en\s*[*_]*\s*:\s*[*_]*\s*([*\d]+)/i);

  return {
    amount,
    detail,
    month,
    year,
    operationDate,
    card: cardMatch?.[1]?.trim(),
  };
}

/** Extrae determinísticamente los campos de un correo de "Compra Exitosa" de BBVA Colombia. */
function parseBbvaEmail(body: string, fallbackIso?: string): BbvaParsed | null {
  const valMatch = body.match(/Valor\s*[*_]*\s*:\s*[*_]*\s*\$?\s*([\d.,]+)/i);
  const estMatch = body.match(/Establecimiento\s*[*_]*\s*:\s*[*_]*\s*([^\n\r]+)/i);
  if (!valMatch || !estMatch) return null;

  const amount = parseMoneyAmount(valMatch[1]);
  // Si el correo venía sin saltos de línea, cortar antes del siguiente campo ("Valor:", "Hora:", etc.)
  const detail = estMatch[1]
    .replace(/\s*(Valor|Hora|Fecha|Tarjeta)\s*[*_]*\s*:.*$/i, "")
    .replace(/^[*_\s]+|[*_\s]+$/g, "")
    .trim();
  if (amount <= 0 || !detail) return null;

  const { month, year, operationDate } = extractBbvaDate(body, fallbackIso);
  const cardMatch = body.match(/Tarjeta\s+terminada\s+en\s*[*_]*\s*:\s*[*_]*\s*([*\d]+)/i);

  return {
    amount,
    detail,
    month,
    year,
    operationDate,
    card: cardMatch?.[1]?.trim(),
  };
}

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

function isIngestAuthorized(req: Request): boolean {
  const expected = process.env.AUTO_INGEST_SECRET || process.env.APP_PASSWORD;
  if (!expected) return false;
  const headerPass = req.headers.get("x-app-password") || req.headers.get("x-webhook-secret");
  const auth = req.headers.get("authorization") || "";
  const bearer = auth.toLowerCase().startsWith("bearer ") ? auth.slice(7).trim() : "";
  return headerPass === expected || bearer === expected;
}

export async function GET() {
  return NextResponse.json({ status: "Auto-ingest webhook endpoint is active" });
}

export async function POST(req: Request) {
  if (!isIngestAuthorized(req)) {
    return NextResponse.json({ ok: false, error: "Unauthorized" }, { status: 401 });
  }

  let dedupKey = "";
  try {
    const payload = await req.json();
    const action = String(payload.action || "").trim().toLowerCase();
    const source = String(payload.source || "").trim();
    const from = String(payload.from || "").trim();
    const subject = String(payload.subject || "").trim();
    const title = String(payload.title || "").trim();
    const rawBody = String(payload.body || payload.text || "").trim();
    const explicitMethod = String(payload.method || "").trim();
    const externalId = String(payload.externalId || "").trim();
    const emailDate = parseIsoDateParts(String(payload.emailDate || ""))?.iso;

    if (!rawBody && !title) {
      return NextResponse.json({ ok: false, error: "Missing body/text" }, { status: 400 });
    }

    const isBbva =
      from.toLowerCase().includes("bbva") ||
      source.toLowerCase().includes("bbva") ||
      rawBody.toLowerCase().includes("bbva");

    // Clave de deduplicación (NO usar Ref:09919925 porque BBVA repite el mismo Ref en todos los correos)
    dedupKey =
      externalId || `${action}|${source}|${title}|${rawBody.slice(0, 160)}`;

    if (dedupKey && isDuplicate(dedupKey)) {
      return NextResponse.json({ ok: true, skipped: true, reason: "duplicate" });
    }

    // 1. Manejo de compras rechazadas / no exitosas (elimina la fila si ya se había registrado)
    if (action === "reject" || (isBbva && isBbvaRejection(subject, rawBody))) {
      const rej = parseBbvaRejection(rawBody, emailDate);
      if (!rej) {
        return NextResponse.json({ ok: true, skipped: true, reason: "rejection_unparseable" });
      }

      const { rows } = await readAll();
      const norm = (s: string) =>
        s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\s+/g, " ").trim();
      const rejMerchant = norm(rej.detail);
      const rejMonthIdx = MONTHS.indexOf(rej.month);

      // Buscar del más reciente al más antiguo una fila de TC con mismo monto, comercio y fecha cercana
      let targetRow: { row: number; detail: string; date: string } | null = null;
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i];
        const concept = String(r.values[2] ?? "");
        const method = String(r.values[9] ?? "");
        const val = typeof r.values[6] === "number" ? Math.abs(r.values[6] as number) : 0;
        if (concept !== "Gastos" || val !== rej.amount) continue;
        if (!method.toLowerCase().includes("tarjeta")) continue;

        const rowDetail = String(r.values[5] ?? "").trim();
        const rowDetailNorm = norm(rowDetail);
        if (rejMerchant && rowDetailNorm && !rowDetailNorm.includes(rejMerchant) && !rejMerchant.includes(rowDetailNorm)) {
          continue;
        }

        const rowDate = formatCellDate(r.values[10]);
        if (rej.operationDate && rowDate) {
          const diff = daysBetweenIso(rej.operationDate, rowDate);
          if (diff !== null && diff > 2) continue;
        } else if (typeof r.values[1] === "number" && rejMonthIdx >= 0) {
          const d = serialDate(r.values[1] as number);
          if (d.getUTCMonth() !== rejMonthIdx || d.getUTCFullYear() !== rej.year) continue;
        }

        targetRow = { row: r.row, detail: rowDetail || rej.detail, date: rowDate || rej.operationDate || "" };
        break;
      }

      if (!targetRow) {
        return NextResponse.json({
          ok: true,
          skipped: true,
          reason: "rejection_no_matching_row",
          amount: rej.amount,
          detail: rej.detail,
        });
      }

      await deleteRow(targetRow.row);

      const token = process.env.TELEGRAM_BOT_TOKEN || DEFAULT_BOT_TOKEN;
      const chatId = process.env.ALLOWED_TELEGRAM_USER_ID || DEFAULT_ALLOWED_USER_ID;
      if (token && chatId) {
        await sendTelegram(
          token,
          chatId,
          `🚫 <b>Registro eliminado automáticamente (Compra rechazada BBVA)</b>\n\n` +
            `💵 <b>Valor:</b> ${escapeHtml(money(rej.amount))}\n` +
            `📝 <b>Comercio:</b> ${escapeHtml(targetRow.detail)}\n` +
            (targetRow.date ? `📅 <b>Fecha:</b> ${escapeHtml(targetRow.date)}\n` : "") +
            `📌 <b>Fila eliminada:</b> #${targetRow.row}`
        );
      }

      return NextResponse.json({
        ok: true,
        action: "deleted_rejected",
        deletedRow: targetRow.row,
      });
    }

    const bbvaData = isBbva ? parseBbvaEmail(rawBody, emailDate) : null;
    const detectedDate = extractBbvaDate(rawBody, emailDate);

    let parsedList: ParsedExpense[] = [];

    if (bbvaData) {
      // Usamos Gemini solo para clasificar el concepto oficial según el comercio;
      // monto, fecha, comercio y medio de pago (TC) vienen determinísticos del correo de BBVA.
      const cleanPrompt = `Compra con Tarjeta de Crédito BBVA en "${bbvaData.detail}" por ${bbvaData.amount} pesos en ${bbvaData.month} ${bbvaData.year}.`;
      let categoryDesc = "Imprevistos";
      try {
        const aiList = await parseExpensesWithGemini(cleanPrompt);
        if (aiList[0]?.desc) {
          categoryDesc = aiList[0].desc;
        }
      } catch (e) {
        console.warn("Gemini falló clasificando correo BBVA, usando Imprevistos:", e);
      }

      parsedList = [
        {
          concept: "Gastos",
          amount: bbvaData.amount,
          desc: categoryDesc,
          detail: bbvaData.detail,
          month: bbvaData.month,
          year: bbvaData.year,
          method: PAYMENT_METHODS[0], // BBVA siempre es Tarjeta de Crédito
        },
      ];
    } else {
      const combined = [
        source ? `Fuente: ${source}` : "",
        from ? `Remitente: ${from}` : "",
        subject ? `Asunto: ${subject}` : "",
        title ? `Comercio/Título: ${title}` : "",
        rawBody,
      ]
        .filter(Boolean)
        .join("\n");

      parsedList = await parseExpensesWithGemini(combined);

      if (isBbva || explicitMethod) {
        const forcedMethod =
          isBbva
            ? PAYMENT_METHODS[0]
            : explicitMethod.toLowerCase().includes("ahorro") ||
              explicitMethod.toLowerCase().includes("débito") ||
              explicitMethod.toLowerCase().includes("debito")
            ? PAYMENT_METHODS[1]
            : PAYMENT_METHODS[0];
        parsedList = parsedList.map((item) => ({ ...item, method: forcedMethod }));
      }
    }

    if (parsedList.length === 0) {
      return NextResponse.json({ ok: true, skipped: true, reason: "no_transaction_detected" });
    }

    // Revisar recordatorios pendientes
    let reminders: Reminder[] = [];
    try {
      reminders = await readReminders();
    } catch (e) {
      console.warn("No se pudieron leer recordatorios en ingest:", e);
    }

    const norm = (s: string) =>
      s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();

    type SavedEntry = {
      item: ParsedExpense;
      rowNumber: number;
      linkedReminder: Reminder | null;
    };

    const savedResults: Array<SavedEntry | null> = new Array(parsedList.length).fill(null);
    const pendingBatch: Array<{ idx: number; item: ParsedExpense; cells: Cell[] }> = [];
    const usedReminderRows = new Set<number>();

    for (let i = 0; i < parsedList.length; i++) {
      const item = parsedList[i];
      const monthIdx = MONTHS.indexOf(item.month);
      const targetMonthIdx = monthIdx >= 0 ? monthIdx : new Date().getMonth();
      const targetYear = item.year;

      const userNorm = norm(`${item.detail || ""} ${item.desc || ""}`);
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

      const createdAt =
        bbvaData?.operationDate || detectedDate.operationDate || emailDate || todayBogota();

      if (match) {
        try {
          const rowNumber = await payReminder(match.row, item.amount, item.method, createdAt);
          usedReminderRows.add(match.row);
          savedResults[i] = { item, rowNumber, linkedReminder: match };
          continue;
        } catch (e) {
          console.warn("Fallo vinculando recordatorio en ingest:", e);
        }
      }

      const mSerial = monthSerial(targetYear, targetMonthIdx);
      const val =
        item.concept === "Gastos" ? -Math.abs(item.amount) : Math.abs(item.amount);
      pendingBatch.push({
        idx: i,
        item,
        cells: [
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
        ],
      });
    }

    if (pendingBatch.length > 0) {
      const assignedRows = await appendRows(pendingBatch.map((b) => b.cells));
      for (let j = 0; j < pendingBatch.length; j++) {
        const entry = pendingBatch[j];
        savedResults[entry.idx] = {
          item: entry.item,
          rowNumber: assignedRows[j],
          linkedReminder: null,
        };
      }
    }

    const saved = savedResults.filter((x): x is SavedEntry => x !== null);

    // Enviar confirmación por Telegram con botón [Deshacer]
    const token = process.env.TELEGRAM_BOT_TOKEN || DEFAULT_BOT_TOKEN;
    const chatId = process.env.ALLOWED_TELEGRAM_USER_ID || DEFAULT_ALLOWED_USER_ID;
    const sourceLabel = source || (isBbva ? "BBVA TC" : "Automático");

    if (token && chatId && saved.length > 0) {
      for (const entry of saved) {
        const { item, rowNumber, linkedReminder } = entry;
        const linkedNote = linkedReminder
          ? `\n🔔 <i>¡Recordatorio de «${escapeHtml(linkedReminder.desc)}» marcado como Pagado!</i>`
          : "";

        const reply =
          `🤖 <b>Registro automático (${escapeHtml(sourceLabel)})</b>${linkedNote}\n\n` +
          `💵 <b>Valor:</b> ${escapeHtml(money(item.amount))}\n` +
          `🏷️ <b>Concepto:</b> ${escapeHtml(linkedReminder ? linkedReminder.desc : item.desc)}\n` +
          `📝 <b>Detalles:</b> ${escapeHtml(linkedReminder ? linkedReminder.detalle : item.detail)}\n` +
          `💳 <b>Medio:</b> ${escapeHtml(item.method)}\n` +
          `📅 <b>Período:</b> ${escapeHtml(item.month)} ${item.year}\n` +
          `📌 <b>Fila en Sheets:</b> #${rowNumber}`;

        const callbackData = linkedReminder
          ? `undo_${rowNumber}_${linkedReminder.row}`
          : `undo_${rowNumber}`;

        await sendTelegram(token, chatId, reply, {
          inline_keyboard: [
            [
              {
                text: "🗑️ Deshacer registro",
                callback_data: callbackData,
              },
            ],
          ],
        });
      }
    }

    return NextResponse.json({
      ok: true,
      rows: saved.map((s) => s.rowNumber),
      count: saved.length,
    });
  } catch (err) {
    // Si hubo error 500, liberar dedupKey para permitir reintento posterior
    if (dedupKey) processedKeys.delete(dedupKey);
    console.error("Error en webhook de ingest:", err);
    return NextResponse.json(
      { ok: false, error: (err as Error).message || "Unexpected error" },
      { status: 500 }
    );
  }
}
