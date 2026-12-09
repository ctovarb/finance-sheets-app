import { google } from "googleapis";

const SHEET_ID = process.env.SHEET_ID!;
export const SHEET_NAME = process.env.SHEET_NAME || "2026";
const REMINDERS = "Recordatorios";
const PARAMS = "Parametros";

// ---- Layout hoja "2026": encabezados en B17:L17, datos desde la fila 18.
// B Año | C Mes (siempre día 2 para fórmulas) | D Concepto General | E Subconcepto (FÓRMULA, no se toca)
// F Descripción | G Detalles | H Valor | I Estado | J Saldo Disponible (fórmula) | K Medio de Pago | L Fecha Registro
const HEADER_ROW = 17;

// ---- Layout hoja "Recordatorios": encabezados en B7:K7, datos desde la fila 8.
// B ID | C Fecha | D Mes | E Concepto | F Subconcepto | G Descripción | H Detalles / Cuenta
// I Monto Estimado | J Valor Pagado | K Estado
const REM_HEADER_ROW = 7;

export type Cell = string | number;

function getSheets() {
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL,
    key: (process.env.GOOGLE_PRIVATE_KEY || "").replace(/\\n/g, "\n"),
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
  });
  return google.sheets({ version: "v4", auth });
}

export function isAuthorized(req: Request) {
  const pass = process.env.APP_PASSWORD;
  return !!pass && req.headers.get("x-app-password") === pass;
}

const blank = (c: Cell | undefined) => String(c ?? "").trim() === "";

// ---------------- Mes como fecha ----------------
const EPOCH = 25569; // días entre 1899-12-30 y 1970-01-01
/** Serial de Sheets para el día 2 del mes (convención de control de la hoja). */
export const monthSerial = (year: number, monthIdx: number) =>
  Date.UTC(year, monthIdx, 2) / 86400000 + EPOCH;
export const serialDate = (s: number) => new Date((s - EPOCH) * 86400000);

/** Fecha actual en zona horaria de Colombia (YYYY-MM-DD) para la columna Fecha Registro (L). */
export function todayBogota(): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Bogota",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date());
}

// ---------------- Parametros ----------------
export async function readParams() {
  const res = await getSheets().spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${PARAMS}'!C1:D200`,
  });
  const seen = new Set<string>();
  const items: { desc: string; sub: string }[] = [];
  for (const [d, s] of res.data.values || []) {
    const desc = String(d ?? "").trim();
    if (!desc || seen.has(desc)) continue;
    seen.add(desc);
    items.push({ desc, sub: String(s ?? "").trim() });
  }
  return items;
}

// ---------------- Hoja 2026 ----------------
async function readRaw() {
  const res = await getSheets().spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${SHEET_NAME}'!B${HEADER_ROW}:L`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const values = (res.data.values || []) as Cell[][];
  const headers = (values[0] || []).map((h) => String(h).trim());
  while (headers.length < 11) headers.push("");
  const rows = values.slice(1).map((v, i) => ({
    row: HEADER_ROW + 1 + i,
    values: headers.map((_, c) => v[c] ?? "") as Cell[],
  }));
  return { headers, rows };
}

// Hay datos si Mes, Concepto, Descripción, Detalles o Valor no están vacíos
// (se ignoran Año, Subconcepto y Saldo, que traen valor/fórmula incluso en filas vacías).
const hasData = (v: Cell[]) => [1, 2, 4, 5, 6].some((i) => !blank(v[i]));

export async function readAll() {
  const { headers, rows } = await readRaw();
  return { headers, rows: rows.filter((r) => hasData(r.values)) };
}

/** v: [Año, Mes, Concepto, (Sub ignorado), Desc, Detalles, Valor, Estado, (Saldo ignorado), Medio, FechaRegistro?] */
async function write(row: number, v: Cell[]) {
  // Subconcepto: misma fórmula que usa la hoja; se escribe siempre porque no todas las filas vacías la traen.
  const subFormula = `=IF(F${row}="", "", IFERROR(XLOOKUP(F${row}, Parametros!$C$1:$C$98, Parametros!$D$1:$D$98), "No Encontrado"))`;
  const data: { range: string; values: Cell[][] }[] = [
    { range: `'${SHEET_NAME}'!B${row}:D${row}`, values: [v.slice(0, 3)] },
    { range: `'${SHEET_NAME}'!E${row}`, values: [[subFormula]] },
    { range: `'${SHEET_NAME}'!F${row}:I${row}`, values: [v.slice(4, 8)] },
  ];
  if (v.length > 10 && v[10] !== undefined) {
    data.push({ range: `'${SHEET_NAME}'!K${row}:L${row}`, values: [[v[9] ?? "", v[10]]] });
  } else {
    data.push({ range: `'${SHEET_NAME}'!K${row}`, values: [[v[9] ?? ""]] });
  }
  await getSheets().spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data,
    },
  });
}

export async function appendRow(v: Cell[]) {
  const [row] = await appendRows([v]);
  return row;
}

export async function appendRows(items: Cell[][]): Promise<number[]> {
  if (items.length === 0) return [];
  const { rows } = await readRaw();
  const targetRows: number[] = [];

  for (const r of rows) {
    if (!hasData(r.values)) {
      targetRows.push(r.row);
      if (targetRows.length === items.length) break;
    }
  }

  let nextRow = HEADER_ROW + 1 + rows.length;
  while (targetRows.length < items.length) {
    targetRows.push(nextRow++);
  }

  const defaultDate = todayBogota();
  const data: { range: string; values: Cell[][] }[] = [];
  for (let i = 0; i < items.length; i++) {
    const row = targetRows[i];
    const v = items[i];
    const createdAt = !blank(v[10]) ? v[10] : defaultDate;
    const subFormula = `=IF(F${row}="", "", IFERROR(XLOOKUP(F${row}, Parametros!$C$1:$C$98, Parametros!$D$1:$D$98), "No Encontrado"))`;
    data.push(
      { range: `'${SHEET_NAME}'!B${row}:D${row}`, values: [v.slice(0, 3)] },
      { range: `'${SHEET_NAME}'!E${row}`, values: [[subFormula]] },
      { range: `'${SHEET_NAME}'!F${row}:I${row}`, values: [v.slice(4, 8)] },
      { range: `'${SHEET_NAME}'!K${row}:L${row}`, values: [[v[9] ?? "", createdAt]] }
    );
  }

  await getSheets().spreadsheets.values.batchUpdate({
    spreadsheetId: SHEET_ID,
    requestBody: {
      valueInputOption: "USER_ENTERED",
      data,
    },
  });

  return targetRows;
}

export async function updateRow(row: number, v: Cell[]) {
  await write(row, v);
}

/** Borra los datos de un registro sin eliminar la fila (conserva fórmulas de E y J). */
export async function deleteRow(row: number) {
  await deleteRows([row]);
}

/** Borra los datos de múltiples registros sin eliminar filas (conserva fórmulas de E y J). */
export async function deleteRows(rows: number[]) {
  const valid = rows.filter((r) => r > HEADER_ROW);
  if (valid.length === 0) throw new Error("Fila inválida");
  const ranges: string[] = [];
  for (const row of valid) {
    ranges.push(
      `'${SHEET_NAME}'!B${row}:D${row}`,
      `'${SHEET_NAME}'!F${row}:I${row}`,
      `'${SHEET_NAME}'!K${row}:L${row}`
    );
  }
  await getSheets().spreadsheets.values.batchClear({
    spreadsheetId: SHEET_ID,
    requestBody: { ranges },
  });
}


// ---------------- Recordatorios ----------------
export type Reminder = {
  row: number; id: number; fecha: number; mes: number; concepto: string; sub: string;
  desc: string; detalle: string; estimado: number; pagado: number | ""; estado: string;
};

export async function readReminders(): Promise<Reminder[]> {
  const res = await getSheets().spreadsheets.values.get({
    spreadsheetId: SHEET_ID,
    range: `'${REMINDERS}'!B${REM_HEADER_ROW + 1}:K`,
    valueRenderOption: "UNFORMATTED_VALUE",
  });
  const out: Reminder[] = [];
  ((res.data.values || []) as Cell[][]).forEach((v, i) => {
    if (blank(v[0]) || blank(v[6])) return;
    out.push({
      row: REM_HEADER_ROW + 1 + i,
      id: Number(v[0]), fecha: Number(v[1]), mes: Number(v[2]),
      concepto: String(v[3] ?? ""), sub: String(v[4] ?? ""), desc: String(v[5] ?? ""),
      detalle: String(v[6] ?? ""),
      estimado: typeof v[7] === "number" ? v[7] : 0,
      pagado: typeof v[8] === "number" ? v[8] : "",
      estado: String(v[9] ?? ""),
    });
  });
  return out;
}

/**
 * Registra el pago de un recordatorio: agrega la fila en la hoja 2026 y
 * marca el recordatorio como Pagado con su valor. Los datos del recordatorio
 * se leen de la hoja (no se confía en lo que envía el cliente).
 */
export async function payReminder(row: number, paid: number, method: string, createdAt?: string) {
  const rem = (await readReminders()).find((r) => r.row === row);
  if (!rem) throw new Error("Recordatorio no encontrado");
  if (rem.estado.trim().toLowerCase() === "pagado") throw new Error("Este recordatorio ya está pagado");
  if (!(paid > 0)) throw new Error("Valor inválido");

  const d = serialDate(rem.mes);
  const year = d.getUTCFullYear();
  const sign = rem.concepto === "Gastos" ? -1 : 1;
  const sheetRow = await appendRow([
    year, monthSerial(year, d.getUTCMonth()), rem.concepto, "", rem.desc,
    rem.detalle, sign * paid, "✅", "", method, createdAt || todayBogota(),
  ]);

  await getSheets().spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `'${REMINDERS}'!J${row}:K${row}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [[paid, "Pagado"]] },
  });
  return sheetRow;
}

/** Desmarca un recordatorio pagado y lo vuelve a dejar en Pendiente. */
export async function unpayReminder(row: number) {
  if (row <= REM_HEADER_ROW) throw new Error("Fila inválida");
  await getSheets().spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `'${REMINDERS}'!J${row}:K${row}`,
    valueInputOption: "USER_ENTERED",
    requestBody: { values: [["", "Pendiente"]] },
  });
}
