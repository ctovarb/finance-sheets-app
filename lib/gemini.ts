import { readParams } from "./sheets";
import { MONTHS, PAYMENT_METHODS } from "./categories";

export type ParsedExpense = {
  concept: "Gastos" | "Ingresos";
  amount: number;
  desc: string;
  detail: string;
  month: string;
  year: number;
  method: string;
};

export type GeminiInput =
  | { type: "text"; text: string }
  | { type: "audio"; audioBase64: string; mimeType: string };

export async function parseExpenseWithGemini(
  input: string | GeminiInput
): Promise<ParsedExpense> {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY no está configurada en las variables de entorno.");
  }

  // Obtenemos los conceptos/categorías oficiales de la hoja
  const params = await readParams();
  const categoryList = params.map((p) => `- ${p.desc} (Tipo: ${p.sub})`).join("\n");

  const now = new Date();
  const currentMonth = MONTHS[now.getMonth()];
  const currentYear = now.getFullYear();

  const isAudio = typeof input === "object" && input.type === "audio";
  const userTextPrompt =
    typeof input === "string"
      ? `Mensaje del usuario: "${input}"`
      : input.type === "text"
      ? `Mensaje del usuario: "${input.text}"`
      : `El usuario ha enviado una nota de voz adjunta. Escúchala con atención y extrae la información del gasto o ingreso.`;

  const prompt = `
Eres un asistente contable financiero personal para Colombia.
Tu tarea es analizar el gasto o ingreso expresado por el usuario y extraer con precisión la información para registrarlo en una hoja de Google Sheets.

${userTextPrompt}

Contexto temporal de referencia:
- Mes actual: ${currentMonth}
- Año actual: ${currentYear}

Lista oficial de conceptos disponibles en la hoja:
${categoryList}

Instrucciones de mapeo:
1. "concept": Debe ser "Gastos" (si dice gasté, compré, pagué, debitaron, salida, etc.) o "Ingresos" (si dice me pagaron, recibí, sueldo, abono, consignaron, etc.).
2. "amount": Valor numérico positivo (número entero en pesos colombianos COP). Ej: "5000" o "5 mil" o "5k" -> 5000; "2.5 millones" -> 2500000; "15000" -> 15000.
3. "desc": DEBES seleccionar el concepto más afín y exacto de la lista oficial de arriba (devuelve únicamente el texto de la descripción, por ejemplo "Mercado", "Restaurante", "Panadería", "Gasolina", etc.). Si no hay coincidencia exacta, usa la más cercana o "Varios".
4. "detail": Detalle conciso del movimiento (ej. "Panadería barrio", "Almuerzo con compañeros", "Compra semanal Éxito", etc.).
5. "month": Mes al que aplica en minúsculas (ej. "${currentMonth}"). Si no se menciona otro mes, usa "${currentMonth}".
6. "year": Año numérico (ej. ${currentYear}).
7. "method": Debe ser estrictamente una de estas dos opciones:
   - "Tarjeta de Crédito" (si menciona tarjeta, tc, crédito, tarjeta de crédito, etc.)
   - "Cuenta Corriente/Ahorros" (si menciona débito, efectivo, transferencia, ahorros, cuenta, nequi, daviplata, etc. O por defecto si no especifica tarjeta de crédito).

Responde ÚNICAMENTE un objeto JSON válido con esta estructura:
{
  "concept": "Gastos" | "Ingresos",
  "amount": number,
  "desc": string,
  "detail": string,
  "month": string,
  "year": number,
  "method": "Tarjeta de Crédito" | "Cuenta Corriente/Ahorros"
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
  }

  // Modelos compatibles con la API key (con fallback en caso de alta demanda)
  const modelsToTry = ["gemini-3.5-flash", "gemini-3.5-flash-lite"];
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
      // Intentar con el siguiente modelo de fallback
    }
  }

  if (!rawJson) {
    throw new Error("No se pudo obtener una respuesta válida de Gemini.");
  }

  const parsed = JSON.parse(rawJson);
  const monthLower = String(parsed.month || "").toLowerCase().trim();

  const originalRef =
    typeof input === "string"
      ? input
      : input.type === "text"
      ? input.text
      : "Nota de voz";

  return {
    concept: parsed.concept === "Ingresos" ? "Ingresos" : "Gastos",
    amount: Math.abs(Number(parsed.amount) || 0),
    desc: String(parsed.desc || "Varios").trim(),
    detail: String(parsed.detail || originalRef).trim(),
    month: MONTHS.includes(monthLower) ? monthLower : currentMonth,
    year: Number(parsed.year) || currentYear,
    method: String(parsed.method || "").includes("Crédito")
      ? PAYMENT_METHODS[0]
      : PAYMENT_METHODS[1],
  };
}
