import { readParams, todayBogota } from "./sheets";
import { MONTHS, PAYMENT_METHODS } from "./categories";

export type ParsedExpense = {
  concept: "Gastos" | "Ingresos";
  amount: number;
  desc: string;
  detail: string;
  month: string;
  year: number;
  method: string;
  date?: string; // Fecha exacta YYYY-MM-DD si aparece en el recibo/lista (columna L)
  rejected?: boolean; // true si la transacción aparece marcada como Rechazada/Declinada/Cancelada
};

export type GeminiInput =
  | { type: "text"; text: string }
  | { type: "audio"; audioBase64: string; mimeType: string }
  | { type: "image"; imageBase64: string; mimeType: string; caption?: string };

let cachedParams: { desc: string; sub: string }[] | null = null;
let cachedParamsTime = 0;
const PARAMS_CACHE_TTL = 1000 * 60 * 15; // 15 minutos de caché en memoria

async function getParamsWithCache() {
  const now = Date.now();
  if (cachedParams && now - cachedParamsTime < PARAMS_CACHE_TTL) {
    return cachedParams;
  }
  try {
    cachedParams = await readParams();
    cachedParamsTime = now;
    return cachedParams;
  } catch (err) {
    if (cachedParams) return cachedParams;
    throw err;
  }
}

export function isReminderQuery(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (
    t.startsWith("/recordatorios") ||
    t.startsWith("/recibos") ||
    t.startsWith("/pendientes")
  ) {
    return true;
  }
  return (
    t.includes("recordatorio") ||
    t.includes("recibos pendientes") ||
    t.includes("recibo pendiente") ||
    t.includes("falta por pagar") ||
    t.includes("falta pagar") ||
    t.includes("pendiente por pagar") ||
    t.includes("pendientes de pagar") ||
    t.includes("pendientes por pagar") ||
    t.includes("qué debo") ||
    t.includes("que debo") ||
    t.includes("cuentas pendientes") ||
    t.includes("facturas pendientes") ||
    t.includes("factura pendiente")
  );
}

export function isQueryIntent(text: string): boolean {
  const t = text.trim().toLowerCase();
  if (t.startsWith("¿") || t.startsWith("?")) return true;
  if (
    t.startsWith("/resumen") ||
    t.startsWith("/balance") ||
    t.startsWith("/gastos") ||
    t.startsWith("/totales")
  ) {
    return true;
  }
  const queryKeywords = [
    "cuánto he gastado",
    "cuanto he gastado",
    "cuánto llevo",
    "cuanto llevo",
    "cuánto gasté",
    "cuanto gaste",
    "cómo voy",
    "como voy",
    "saldo",
    "balance",
    "resumen",
    "total de gastos",
    "total gastos",
    "mis gastos",
    "en qué he gastado",
    "en que he gastado",
    "mayor gasto",
    "cuánto hay",
    "cuanto hay",
    "cuánto me queda",
    "cuanto me queda",
    "informe",
  ];
  return queryKeywords.some((k) => t.includes(k));
}

function normalizeParsedItem(
  raw: Record<string, unknown>,
  currentMonth: string,
  currentYear: number,
  originalRef: string
): ParsedExpense {
  const monthLower = String(raw.month || "").toLowerCase().trim();
  const mStr = String(raw.method || "").toLowerCase();
  const isAccount =
    mStr.includes("ahorro") ||
    mStr.includes("corriente") ||
    mStr.includes("débito") ||
    mStr.includes("debito") ||
    mStr.includes("efectivo") ||
    mStr.includes("transferencia") ||
    mStr.includes("nequi") ||
    mStr.includes("daviplata");

  const rawDate = String(raw.date || "").trim();
  const validDate = /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : undefined;

  return {
    concept: raw.concept === "Ingresos" ? "Ingresos" : "Gastos",
    amount: Math.abs(Number(raw.amount) || 0),
    desc: String(raw.desc || "Varios").trim(),
    detail: String(raw.detail || originalRef).trim(),
    month: MONTHS.includes(monthLower) ? monthLower : currentMonth,
    year: Number(raw.year) || currentYear,
    method: isAccount ? PAYMENT_METHODS[1] : PAYMENT_METHODS[0], // Tarjeta de Crédito por defecto
    date: validDate,
    rejected: Boolean(raw.rejected),
  };
}

export async function parseExpensesWithGemini(
  input: string | GeminiInput
): Promise<ParsedExpense[]> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en las variables de entorno.");
  }

  // Obtenemos los conceptos/categorías oficiales de la hoja (con caché en memoria)
  const params = await getParamsWithCache();
  const categoryList = params.map((p) => `- ${p.desc} (Tipo: ${p.sub})`).join("\n");

  const [bogYear, bogMonth] = todayBogota().split("-").map(Number);
  const currentMonth = MONTHS[(bogMonth || 1) - 1] || MONTHS[0];
  const currentYear = bogYear || new Date().getFullYear();

  const isAudio = typeof input === "object" && input.type === "audio";
  const isImage = typeof input === "object" && input.type === "image";

  let userTextPrompt = "";
  if (typeof input === "string") {
    userTextPrompt = `Mensaje del usuario: "${input}"`;
  } else if (input.type === "text") {
    userTextPrompt = `Mensaje del usuario: "${input.text}"`;
  } else if (input.type === "audio") {
    userTextPrompt = `El usuario ha enviado una nota de voz adjunta. Escúchala con atención y extrae TODOS los gastos o ingresos independientes mencionados.`;
  } else if (input.type === "image") {
    userTextPrompt = `El usuario ha adjuntado una IMAGEN (puede ser una factura/recibo único O una captura de pantalla con MÚLTIPLES notificaciones/movimientos bancarios, ej. Google Wallet, Apple Pay, notificaciones del banco o extracto).${
      input.caption ? ` Comentario adicional del usuario: "${input.caption}"` : ""
    }\nInspecciona la imagen completa de arriba a abajo y extrae CADA transacción independiente que aparezca.`;
  }

  const prompt = `
Eres un asistente contable financiero personal para Colombia.
Tu tarea es analizar los gastos, recibos, facturas, notificaciones de pago o ingresos expresados por el usuario y extraer con precisión CADA movimiento independiente para registrarlo en Google Sheets.

${userTextPrompt}

Contexto temporal de referencia:
- Mes actual: ${currentMonth}
- Año actual: ${currentYear}

Lista oficial de conceptos disponibles en la hoja:
${categoryList}

REGLA CRÍTICA SOBRE MÚLTIPLES TRANSACCIONES Y RECHAZOS:
- Si la imagen o el mensaje contiene VARIAS transacciones independientes (por ejemplo: una captura o texto copiado de Google Wallet / banco, un listado de movimientos, o un texto/audio como "gasté 10mil en pan y 50mil en gasolina"), DEBES devolver UN elemento separado dentro del arreglo "transactions" por CADA transacción. No omitas ninguna.
- Si es UNA SOLA factura o tirilla de un mismo comercio con varios productos y un TOTAL final (ej. una factura de supermercado con leche, pan, huevos y TOTAL $85.000), devuelve UN SOLO elemento con el TOTAL pagado.
- TRANSACCIONES RECHAZADAS: En Google Wallet o extractos, cada fila es un intento independiente. Si una fila específica dice "Rechazado", "Declinado", "Fallido", "Cancelado", "Anulado" o "Reversado", marca "rejected": true SOLO en esa fila específica. Si hay OTRA fila del mismo comercio/valor que NO dice "Rechazado" (es aprobada), esa otra fila DEBE llevar "rejected": false (NO las cruces ni las canceles entre sí).

Instrucciones de mapeo para cada elemento de "transactions":
1. "concept": Debe ser "Gastos" (compras, recibos, facturas, pagos, salidas, etc.) o "Ingresos" (sueldo, transferencias a favor, abonos recibidos, etc.).
2. "amount": Valor numérico positivo (número entero en pesos colombianos COP, sin puntos ni comas de miles). Ej: "COP 94,430" -> 94430; "$16,100" -> 16100; "5 mil" o "5k" -> 5000; "2.5 millones" -> 2500000. Si es una factura o recibo único, usa el TOTAL o TOTAL A PAGAR.
3. "desc": DEBES seleccionar el concepto más afín y exacto de la lista oficial de arriba (devuelve únicamente el texto de la descripción, por ejemplo "Mercado", "Entretenimiento y Comidas", "Café", "Carro Gasolina", "Imprevistos", etc.):
   - Si es comida fuera, restaurantes, bares, delivery, salidas -> "Entretenimiento y Comidas".
   - Si es mercado, víveres, panadería, supermercado -> "Mercado".
   - Si es café, panadería pequeña o cafetería de paso -> "Café" o "Mercado".
   - Si es gasolina o combustible -> "Carro Gasolina" o "Moto Gasolina".
   - Si es comida/veterinaria para mascotas -> "Niñas Comida", "Niñas Baño" o "Medicamentos Zimba".
   - Si son servicios públicos -> "Recibo Luz", "Recibo Agua", "Recibo Gas", "Recibo Claro", "Recibo Internet Movistar".
   - Si no encaja en ninguna categoría cotidiana -> "Imprevistos".
4. "detail": Detalle conciso del movimiento (ej. nombre exacto del comercio como "MEDIPIEL FONTANAR", "Peaje Andes", "BOLD SA*LA OVEJA", etc.).
5. "month": Mes al que aplica en minúsculas (ej. "${currentMonth}"). Si en el recibo, lista o mensaje se ve una fecha como "8 dic" o "10 nov", usa ese mes en minúsculas. De lo contrario usa "${currentMonth}".
6. "year": Año numérico (ej. ${currentYear}).
7. "date": Si en el recibo, notificación o lista aparece un día específico (ej. "10 dic", "8 dic", "2026-12-08"), devuelve la fecha exacta en formato "YYYY-MM-DD" (usando ${currentYear} si el año no aparece explícito). Si no se menciona ningún día específico, devuelve "".
8. "method": DEBE SER POR DEFECTO "Tarjeta de Crédito":
   - "Tarjeta de Crédito": ÚSALO POR DEFECTO siempre que no se mencione medio de pago, o si menciona tarjeta, tc, crédito, visa, mastercard, amex, google wallet con tarjeta de crédito, etc.
   - "Cuenta Corriente/Ahorros": ÚSALO ÚNICAMENTE si menciona explícitamente débito, efectivo, transferencia, cuenta de ahorros, ahorros, nequi, daviplata, etc.
9. "rejected": true SOLO si esa fila específica indica "Rechazado", "Declinado", "Fallido", "Cancelado" o "Reversado". En cualquier compra normal/aprobada, false.

Responde ÚNICAMENTE un objeto JSON válido con esta estructura:
{
  "transactions": [
    {
      "concept": "Gastos" | "Ingresos",
      "amount": number,
      "desc": string,
      "detail": string,
      "month": string,
      "year": number,
      "date": string,
      "method": "Tarjeta de Crédito" | "Cuenta Corriente/Ahorros",
      "rejected": boolean
    }
  ]
}
`;

  const parts: Array<Record<string, unknown>> = [{ text: prompt }];

  if (isAudio && typeof input === "object" && input.type === "audio") {
    parts.push({
      inline_data: {
        mime_type: input.mimeType || "audio/ogg",
        data: input.audioBase64,
      },
    });
  } else if (isImage && typeof input === "object" && input.type === "image") {
    parts.push({
      inline_data: {
        mime_type: input.mimeType || "image/jpeg",
        data: input.imageBase64,
      },
    });
  }

  // Modelos compatibles con la API key (ultra-rápido flash-lite primero)
  const modelsToTry = ["gemini-3.5-flash-lite", "gemini-3.5-flash"];
  let rawJson = "";

  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts }],
          generationConfig: {
            response_mime_type: "application/json",
            temperature: 0.1,
          },
        }),
      });

      if (response.ok) {
        const data = await response.json();
        rawJson = data.candidates?.[0]?.content?.parts?.[0]?.text || "";
        if (rawJson) break;
      }
    } catch {
      // Siguiente modelo de fallback
    }
  }

  if (!rawJson) {
    throw new Error("No se pudo obtener una respuesta válida de Gemini.");
  }

  const parsed = JSON.parse(rawJson);

  const originalRef =
    typeof input === "string"
      ? input
      : input.type === "text"
      ? input.text
      : input.type === "image"
      ? "Foto de recibo"
      : "Nota de voz";

  const rawList: Array<Record<string, unknown>> = Array.isArray(parsed)
    ? parsed
    : Array.isArray(parsed?.transactions)
    ? parsed.transactions
    : parsed && typeof parsed === "object"
    ? [parsed]
    : [];

  return rawList
    .map((item) => normalizeParsedItem(item, currentMonth, currentYear, originalRef))
    .filter((item) => item.amount > 0);
}

export async function parseExpenseWithGemini(
  input: string | GeminiInput
): Promise<ParsedExpense> {
  const list = await parseExpensesWithGemini(input);
  if (list.length > 0) return list[0];
  const now = new Date();
  return {
    concept: "Gastos",
    amount: 0,
    desc: "Varios",
    detail: "",
    month: MONTHS[now.getMonth()],
    year: now.getFullYear(),
    method: PAYMENT_METHODS[0],
  };
}

export function computeFinanceStats(rowsData: Array<{ row: number; values: (string | number)[] }>) {
  const stats: Record<
    string,
    {
      ingresos: number;
      gastosTotal: number;
      gastosSinPagoTC: number;
      pagoTC: number;
      balanceNeto: number;
      categorias: Record<string, number>;
      mayoresGastos: Array<{ desc: string; detail: string; valor: number; medio: string }>;
    }
  > = {};

  rowsData.forEach((r) => {
    const [, mSerial, concept, , desc, detail, val, , , method] = r.values;
    if (typeof mSerial === "number" && typeof val === "number") {
      const d = new Date((mSerial - 25569) * 86400000);
      const m = MONTHS[d.getUTCMonth()];
      const y = d.getUTCFullYear();
      const key = `${m} ${y}`;
      if (!stats[key]) {
        stats[key] = {
          ingresos: 0,
          gastosTotal: 0,
          gastosSinPagoTC: 0,
          pagoTC: 0,
          balanceNeto: 0,
          categorias: {},
          mayoresGastos: [],
        };
      }
      if (concept === "Ingresos") {
        stats[key].ingresos += val;
      } else if (concept === "Gastos") {
        const absVal = Math.abs(val);
        stats[key].gastosTotal += absVal;
        if (String(desc).trim() === "Pago Tarjeta de Crédito") {
          stats[key].pagoTC += absVal;
        } else {
          stats[key].gastosSinPagoTC += absVal;
        }
        const catKey = String(desc || "Varios").trim();
        stats[key].categorias[catKey] = (stats[key].categorias[catKey] || 0) + absVal;
        stats[key].mayoresGastos.push({
          desc: catKey,
          detail: String(detail || ""),
          valor: absVal,
          medio: String(method || ""),
        });
      }
    }
  });

  for (const k of Object.keys(stats)) {
    stats[k].balanceNeto = stats[k].ingresos - stats[k].gastosTotal;
    stats[k].mayoresGastos.sort((a, b) => b.valor - a.valor);
    stats[k].mayoresGastos = stats[k].mayoresGastos.slice(0, 5);
  }

  return stats;
}

export async function answerFinanceQuery(
  userQuestion: string,
  rowsData: Array<{ row: number; values: (string | number)[] }>
): Promise<string> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en las variables de entorno.");
  }

  const [bogYear, bogMonth] = todayBogota().split("-").map(Number);
  const currentMonth = MONTHS[(bogMonth || 1) - 1] || MONTHS[0];
  const currentYear = bogYear || new Date().getFullYear();

  const stats = computeFinanceStats(rowsData);

  const prompt = `
Eres un asistente financiero personal para Colombia. Tienes acceso a los cálculos matemáticos EXACTOS de los registros contables del usuario en Google Sheets.

Fecha actual de referencia: ${currentMonth} de ${currentYear}.

Pregunta del usuario: "${userQuestion}"

Resumen estadístico y totales matemáticos por mes (calculados con precisión determinística):
${JSON.stringify(stats, null, 2)}

Instrucciones estrictas para responder:
1. Utiliza ÚNICAMENTE las cifras ya calculadas en el JSON de arriba. NO intentes recalcular o inventar sumas diferentes.
2. Formato de moneda: Muestra siempre las cifras en pesos colombianos con formato legible (ej: <b>$ 17.024.407 COP</b>).
3. Si el usuario pregunta por un mes específico (ej. "noviembre" o "noviembre 2026"):
   - Ingresos: usa el valor exacto de "ingresos".
   - Gastos totales: usa el valor exacto de "gastosTotal" (si aplica, puedes aclarar que $ ${stats["noviembre 2026"]?.pagoTC || 0} corresponden a pagos de tarjeta de crédito).
   - Balance neto: usa "balanceNeto".
4. Si preguntan por categorías o mayores gastos, usa los desgloses en "categorias" y "mayoresGastos".
5. Mantén la respuesta concisa, clara, directa, amable y bien estructurada.
6. Usa formato HTML compatible con Telegram (<b>negrita</b>, <i>cursiva</i>).
`;

  const modelsToTry = ["gemini-3.5-flash-lite", "gemini-3.5-flash"];
  for (const model of modelsToTry) {
    try {
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
          generationConfig: {
            temperature: 0.1,
          },
        }),
      });

      if (response.ok) {
        const data = await response.json();
        const text = data.candidates?.[0]?.content?.parts?.[0]?.text;
        if (text) return text.trim();
      }
    } catch {}
  }

  throw new Error("No se pudo obtener respuesta de Gemini para la consulta.");
}
