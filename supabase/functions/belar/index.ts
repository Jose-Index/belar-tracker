// BTP · función Edge "belar" (Supabase) — segunda puerta de Belar, sin pasar por Vercel (07/12/2026).
// Mismas rutas y mismos permisos que api/belar-lectura, api/belar-escritura, api/quotes y api/history del repo.
//   GET  /functions/v1/belar/lectura?que=todo|posiciones|alertas|calendario|liquidez|historico|esquema|tabla
//   POST /functions/v1/belar/escritura   { tabla, accion, datos, filtro, nota }
//   POST /functions/v1/belar/cierre      { position_id, ticker, closed_date, closed_value, close_reason, … }
//   POST /functions/v1/belar/aviso       { titulo, mensaje, prioridad }
//   GET  /functions/v1/belar/quotes?symbols=A,B
//   GET  /functions/v1/belar/history?symbol=X&range=3y&ohlc=1
//   GET  /functions/v1/belar/estado
// Autorización: Authorization: Bearer <BELAR_TOKEN> (o x-belar-token). Aquí solo vive la huella SHA-256 del token.
// Base de datos: clave de servicio que Supabase inyecta en la función (SUPABASE_SERVICE_ROLE_KEY).
// Único borrado: la baja de la posición en la ruta cierre.
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const HUELLA = "<SHA-256 del BELAR_TOKEN>"; // el valor real solo está en la función desplegada
const URL_SB = (Deno.env.get("SUPABASE_URL") || "").replace(/\/+$/, "");
const SECRET = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const UA = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)" };
const ahora = () => new Date().toISOString();

const json = (obj: unknown, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store, max-age=0" } });

async function sha256(t: string) {
  const b = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t));
  return [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");
}
async function autorizado(req: Request) {
  const a = req.headers.get("authorization") || "";
  const tok = a.startsWith("Bearer ") ? a.slice(7) : (req.headers.get("x-belar-token") || "");
  if (!tok) return false;
  const h = await sha256(tok);
  let dif = h.length ^ HUELLA.length;
  for (let i = 0; i < Math.min(h.length, HUELLA.length); i++) dif |= h.charCodeAt(i) ^ HUELLA.charCodeAt(i);
  return dif === 0;
}

const cab = () => SECRET.startsWith("eyJ") ? { apikey: SECRET, Authorization: "Bearer " + SECRET } : { apikey: SECRET };
async function rest(path: string, o: { method?: string; body?: unknown; prefer?: string } = {}) {
  const headers: Record<string, string> = { ...cab(), "Content-Type": "application/json", "Cache-Control": "no-cache" };
  if (o.prefer) headers.Prefer = o.prefer;
  const r = await fetch(URL_SB + "/rest/v1/" + path, { method: o.method || "GET", headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
  const texto = await r.text();
  let datos: unknown = null;
  try { datos = texto ? JSON.parse(texto) : null; } catch { datos = texto; }
  if (!r.ok) throw new Error("Supabase " + r.status + " en " + path + ": " + (typeof datos === "string" ? datos : JSON.stringify(datos)));
  return datos;
}
async function esquema() {
  const r = await fetch(URL_SB + "/rest/v1/", { headers: { ...cab(), Accept: "application/openapi+json" } });
  if (!r.ok) throw new Error("no se pudo leer el esquema: HTTP " + r.status);
  const j = await r.json();
  const out: Record<string, { col: string; tipo: string; requerida: boolean }[]> = {};
  for (const [tabla, def] of Object.entries<any>(j.definitions || {})) {
    out[tabla] = Object.entries<any>(def.properties || {}).map(([col, p]) => ({ col, tipo: p.format || p.type || "?", requerida: (def.required || []).includes(col) }));
  }
  return out;
}

const TABLAS_LIBRES = new Set(["positions", "position_history", "position_notes", "alerts", "calendar_events", "weekly_snapshots", "position_snapshots", "contributions", "symbols", "repositorio", "plan_rector", "hitos", "quotes", "frases", "yearly_results", "app_state", "verdict_history", "positions_sandbox", "universo"]);

async function lectura(q: URLSearchParams) {
  const que = q.get("que") || "todo";
  const limite = Math.min(Number(q.get("limite") || q.get("limit") || 500), 5000);
  const out: Record<string, unknown> = { served_at: ahora(), que, via: "supabase-edge" };
  if (que === "esquema") { out.esquema = await esquema(); return json(out); }
  if (que === "tabla") {
    const tabla = q.get("tabla") || "";
    if (!TABLAS_LIBRES.has(tabla)) return json({ error: "tabla no permitida", permitidas: [...TABLAS_LIBRES] }, 400);
    const orden = q.get("orden");
    out[tabla] = await rest(tabla + "?select=*&limit=" + limite + (orden ? "&order=" + encodeURIComponent(orden) : ""));
    return json(out);
  }
  const quiere = (k: string) => que === "todo" || que === k;
  const t: Promise<unknown>[] = [];
  if (quiere("posiciones")) t.push(rest("positions?select=*&order=broker,ticker&limit=" + limite).then((d) => out.posiciones = d));
  if (quiere("alertas")) t.push(rest("alerts?select=*&order=created_at.desc&limit=" + limite).then((d) => out.alertas = d));
  if (quiere("calendario")) t.push(rest("calendar_events?select=*&event_date=gte." + ahora().slice(0, 10) + "&order=event_date&limit=" + limite).then((d) => out.calendario = d));
  if (quiere("liquidez")) t.push(rest("app_state?select=*").then((d) => out.app_state = d));
  if (quiere("historico")) t.push(rest("position_history?select=*&order=closed_date.desc.nullslast,created_at.desc&limit=" + limite).then((d) => out.cerradas = d));
  if (que === "todo") t.push(rest("weekly_snapshots?select=*&order=week_end.desc&limit=4").then((d) => out.ultimos_snapshots = d));
  if (t.length === 0) return json({ error: "que no reconocido", valores: "todo|posiciones|alertas|calendario|liquidez|historico|esquema|tabla" }, 400);
  await Promise.all(t);
  return json(out);
}

const PERMITIDAS: Record<string, string[]> = {
  positions: ["insert", "update", "upsert"],
  alerts: ["insert", "update", "upsert"],
  calendar_events: ["insert", "update", "upsert"],
  position_notes: ["insert"],
  repositorio: ["insert", "update", "upsert"],
  verdict_history: ["insert"],
  symbols: ["insert", "update"],
  contributions: ["insert"],
  app_state: ["update", "upsert"],
};

async function escritura(req: Request) {
  const body = await req.json().catch(() => ({}));
  const { tabla, accion, datos, filtro, nota } = body as any;
  const filas = Array.isArray(datos) ? datos : (datos ? [datos] : []);
  if (!PERMITIDAS[tabla]) return json({ error: "tabla no permitida", permitidas: Object.keys(PERMITIDAS) }, 400);
  if (!PERMITIDAS[tabla].includes(accion)) return json({ error: "acción '" + accion + "' no permitida en " + tabla, permitidas: PERMITIDAS[tabla] }, 400);
  if (filas.length === 0) return json({ error: "datos vacío" }, 400);
  if (accion === "update" && (!filtro || Object.keys(filtro).length === 0)) return json({ error: "update exige filtro" }, 400);
  if (accion === "update" && filas.length !== 1) return json({ error: "update admite un único objeto en datos" }, 400);
  const esq = await esquema();
  const cols = new Set((esq[tabla] || []).map((c) => c.col));
  if (cols.size === 0) return json({ error: "esquema de " + tabla + " no disponible" }, 500);
  const desconocidas = new Set<string>();
  for (const f of filas) for (const k of Object.keys(f)) if (!cols.has(k)) desconocidas.add(k);
  for (const k of Object.keys(filtro || {})) if (!cols.has(k)) desconocidas.add(k);
  if (desconocidas.size) return json({ error: "columnas inexistentes", columnas: [...desconocidas], existentes: [...cols] }, 400);
  let resultado: unknown;
  if (accion === "insert") {
    resultado = await rest(tabla, { method: "POST", body: filas, prefer: "return=representation" });
  } else if (accion === "upsert") {
    resultado = await rest(tabla === "app_state" ? "app_state?on_conflict=key" : tabla, { method: "POST", body: filas, prefer: "return=representation,resolution=merge-duplicates" });
  } else {
    const qs = Object.entries(filtro).map(([k, v]) => encodeURIComponent(k) + "=eq." + encodeURIComponent(String(v))).join("&");
    resultado = await rest(tabla + "?" + qs, { method: "PATCH", body: filas[0], prefer: "return=representation" });
  }
  const n = Array.isArray(resultado) ? resultado.length : 0;
  console.log("[belar-escritura edge] " + ahora() + " " + tabla + " " + accion + " filas=" + n + " filtro=" + JSON.stringify(filtro || null) + " nota=" + (nota || "-"));
  return json({ ok: true, tabla, accion, filas_afectadas: n, resultado, served_at: ahora(), via: "supabase-edge" });
}

// Cierre de UNA posición (07/12/2026, autorizado por José): replica registrarCierre de la app.
// Body: { position_id, ticker, closed_date:'AAAA-MM-DD', closed_value, close_reason, notes?, pl_pct?, nota_repositorio?,
//         sumar_caja?: bool, caja_importe?: número, simular?: bool }
// Orden: alta en position_history → baja de esa única fila de positions (por id Y ticker) → alta en repositorio → caja.
// Si la baja falla, el alta en position_history se deshace. Es el único borrado que admite la función.
async function cierre(req: Request) {
  const b = (await req.json().catch(() => ({}))) as any;
  const id = Number(b.position_id);
  const ticker = String(b.ticker || "");
  const fecha = String(b.closed_date || "");
  const motivo = String(b.close_reason || "");
  const valor = Number(b.closed_value);
  if (!Number.isInteger(id) || id <= 0 || !ticker) return json({ error: "position_id y ticker son obligatorios" }, 400);
  if (b.closed_value === undefined || b.closed_value === null || !Number.isFinite(valor) || valor < 0) return json({ error: "closed_value debe ser un número ≥ 0" }, 400);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(fecha)) return json({ error: "closed_date debe ser AAAA-MM-DD" }, 400);
  if (!motivo) return json({ error: "close_reason es obligatorio (xSL, xTP, manual…)" }, 400);
  const filas = (await rest("positions?select=*&id=eq." + id)) as any[];
  if (!filas.length) return json({ error: "no hay posición abierta con ese id" }, 404);
  const p = filas[0];
  if (p.ticker !== ticker) return json({ error: "el ticker no coincide con el de la posición", posicion: p.ticker }, 409);
  const invertido = Number(p.invested);
  const pl = invertido > 0 ? Math.round((valor / invertido - 1) * 10000) / 100 : null;
  const hist = { ticker: p.ticker, broker: p.broker, entry_date: p.entry_date, closed_date: fecha, invested: p.invested, closed_value: valor,
    pl_pct: b.pl_pct ?? pl, close_reason: motivo, clase: p.clase, fuente: p.fuente, apalancamiento: p.apalancamiento, bloque: p.bloque, notes: b.notes ?? null };
  const plan = { position_history: hist, repositorio: { ticker: p.ticker, estado: "CERRADA", nota: b.nota_repositorio || (motivo + " · captura") },
    baja_positions: { id: p.id, ticker: p.ticker }, caja: b.sumar_caja ? { broker: p.broker, importe: Number(b.caja_importe ?? valor) } : null };
  if (b.simular) return json({ ok: true, simulacion: true, plan, served_at: ahora(), via: "supabase-edge" });
  const h = (await rest("position_history", { method: "POST", body: [hist], prefer: "return=representation" })) as any[];
  let bajas: any[] = [];
  try {
    bajas = (await rest("positions?id=eq." + id + "&ticker=eq." + encodeURIComponent(p.ticker), { method: "DELETE", prefer: "return=representation" })) as any[];
    if (!bajas || !bajas.length) throw new Error("la baja no afectó a ninguna fila");
  } catch (e) {
    await rest("position_history?id=eq." + h[0].id, { method: "DELETE" }).catch(() => {});
    return json({ error: "no se pudo dar de baja la posición; el cierre se ha deshecho: " + String((e as Error).message || e), served_at: ahora() }, 500);
  }
  const avisos: string[] = [];
  let repo: any = null, liquidez: any = null;
  try { repo = ((await rest("repositorio", { method: "POST", body: [plan.repositorio], prefer: "return=representation" })) as any[])[0]; }
  catch (e) { avisos.push("repositorio: " + String((e as Error).message || e)); }
  if (plan.caja && Number.isFinite(plan.caja.importe)) {
    try {
      const a = (await rest("app_state?key=eq.liquidez&select=value")) as any[];
      const v = { ...(a[0]?.value || {}) };
      v[p.broker] = Math.round((Number(v[p.broker] || 0) + plan.caja.importe) * 100) / 100;
      await rest("app_state?key=eq.liquidez", { method: "PATCH", body: { value: v, updated_at: ahora() }, prefer: "return=representation" });
      liquidez = v;
    } catch (e) { avisos.push("caja: " + String((e as Error).message || e)); }
  }
  console.log("[belar-cierre edge] " + ahora() + " " + p.ticker + " id=" + id + " " + motivo + " valor=" + valor + " hist=" + h[0].id);
  return json({ ok: true, position_history: h[0], baja: bajas.map((x) => ({ id: x.id, ticker: x.ticker })), repositorio: repo, liquidez, avisos, served_at: ahora(), via: "supabase-edge" });
}

// Aviso al móvil por el canal del Vigía (ntfy), igual que POST /api/vigia?aviso=1 de Vercel (07/12/2026).
// Body: { titulo, mensaje, prioridad?: 3|4|5, tags?: [] }
const NTFY = "https://ntfy.sh";
const TOPIC = Deno.env.get("NTFY_TOPIC") || "<canal ntfy del Vigía>" /* el valor real solo está en la función desplegada */;
async function aviso(req: Request) {
  const b = (await req.json().catch(() => ({}))) as any;
  const titulo = String(b.titulo || "").slice(0, 120), mensaje = String(b.mensaje || "").slice(0, 900);
  if (!titulo || !mensaje) return json({ error: "POST con titulo y mensaje" }, 400);
  const r = await fetch(NTFY, { method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ topic: TOPIC, title: titulo, message: mensaje, priority: [3, 4, 5].includes(b.prioridad) ? b.prioridad : 3,
      tags: Array.isArray(b.tags) && b.tags.length ? b.tags.slice(0, 3).map(String) : ["bell"], click: "https://btp-belar.vercel.app" }) });
  return json({ ok: r.ok, via: "supabase-edge" }, r.ok ? 200 : 502);
}

async function quote(symbol: string) {
  try {
    const r = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=1mo&interval=1d", { headers: UA });
    if (!r.ok) return { symbol, error: "HTTP " + r.status };
    const j = await r.json();
    const meta = j?.chart?.result?.[0]?.meta;
    if (!meta?.regularMarketPrice) return { symbol, error: j?.chart?.error?.description || "sin datos" };
    const now = Math.floor(Date.now() / 1000);
    const p = meta.currentTradingPeriod || {};
    let state = "closed";
    if (p.regular && now >= p.regular.start && now < p.regular.end) state = "open";
    else if (p.pre && now >= p.pre.start && now < p.pre.end) state = "pre";
    else if (p.post && now >= p.post.start && now < p.post.end) state = "post";
    const res0 = j.chart.result[0];
    const ts: number[] = res0.timestamp || [];
    const closes: (number | null)[] = res0.indicators?.quote?.[0]?.close || [];
    const d = new Date(); const dow = (d.getUTCDay() + 6) % 7;
    const monday = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - dow) / 1000;
    let week_close = null, week_close_at = null;
    for (let i = 0; i < ts.length; i++) if (ts[i] < monday && closes[i] != null) { week_close = closes[i]; week_close_at = ts[i] * 1000; }
    const off = meta.gmtoffset || 0;
    const diaDe = (t: number) => Math.floor((t + off) / 86400);
    const hoy = diaDe(meta.regularMarketTime || now);
    let prev_close = null;
    for (let i = 0; i < ts.length; i++) if (closes[i] != null && diaDe(ts[i]) < hoy) prev_close = closes[i];
    if (prev_close == null) prev_close = meta.previousClose ?? meta.chartPreviousClose ?? null;
    return { symbol, price: meta.regularMarketPrice, prev_close, week_close, week_close_at, currency: meta.currency, market_state: state, quoted_at: (meta.regularMarketTime || now) * 1000 };
  } catch (e) { return { symbol, error: String((e as Error).message || e) }; }
}

const RANGES: Record<string, { range: string; interval: string }> = {
  "1d": { range: "1d", interval: "5m" }, "5d": { range: "5d", interval: "30m" }, "1mo": { range: "1mo", interval: "1d" },
  "3mo": { range: "3mo", interval: "1d" }, "6mo": { range: "6mo", interval: "1d" }, "ytd": { range: "ytd", interval: "1d" },
  "1y": { range: "1y", interval: "1wk" }, "1yd": { range: "1y", interval: "1d" }, "2y": { range: "2y", interval: "1d" },
  "3y": { range: "3y", interval: "1d" }, "5y": { range: "5y", interval: "1wk" }, "max": { range: "max", interval: "1mo" },
};
async function history(q: URLSearchParams) {
  const symbol = q.get("symbol") || "";
  const r = RANGES[q.get("range") || "1mo"] || RANGES["1mo"];
  if (!symbol) return json({ error: "symbol requerido" }, 400);
  const resp = await fetch("https://query1.finance.yahoo.com/v8/finance/chart/" + encodeURIComponent(symbol) + "?range=" + r.range + "&interval=" + r.interval, { headers: UA });
  const j = await resp.json().catch(() => null);
  const result = j?.chart?.result?.[0];
  if (!result) return json({ error: j?.chart?.error?.description || ("sin datos (HTTP " + resp.status + ")") }, 404);
  const ts: number[] = result.timestamp || [];
  const q0 = result.indicators?.quote?.[0] || {};
  const closes = q0.close || [];
  const ohlc = q.get("ohlc") === "1";
  const points = ts.map((t, i) => ohlc ? { t: t * 1000, v: closes[i], h: q0.high?.[i] ?? null, l: q0.low?.[i] ?? null } : { t: t * 1000, v: closes[i] }).filter((p) => p.v != null);
  return json({ symbol, range: r.range, served_at: Date.now(), points, currency: result.meta?.currency, meta: {
    name: result.meta?.longName || result.meta?.shortName || null, exchange: result.meta?.exchangeName || null,
    price: result.meta?.regularMarketPrice ?? null, quoted_at: result.meta?.regularMarketTime ? result.meta.regularMarketTime * 1000 : null } });
}

Deno.serve(async (req: Request) => {
  const u = new URL(req.url);
  const ruta = u.pathname.replace(/\/+$/, "").split("/").pop() || "";
  try {
    if (!(await autorizado(req))) return json({ error: "no autorizado" }, 401);
    if (!URL_SB || !SECRET) return json({ error: "función sin SUPABASE_URL / SUPABASE_SERVICE_ROLE_KEY" }, 500);
    if (ruta === "estado") return json({ ok: true, via: "supabase-edge", served_at: ahora(), clave: SECRET.startsWith("eyJ") ? "jwt" : "sb_secret" });
    if (ruta === "lectura" && req.method === "GET") return await lectura(u.searchParams);
    if (ruta === "escritura" && req.method === "POST") return await escritura(req);
    if (ruta === "cierre" && req.method === "POST") return await cierre(req);
    if (ruta === "aviso" && req.method === "POST") return await aviso(req);
    if (ruta === "quotes" && req.method === "GET") {
      const symbols = (u.searchParams.get("symbols") || "").split(",").map((s) => s.trim()).filter(Boolean).slice(0, 60);
      if (!symbols.length) return json({ error: "symbols requerido" }, 400);
      return json({ served_at: Date.now(), quotes: await Promise.all(symbols.map(quote)) });
    }
    if (ruta === "history" && req.method === "GET") return await history(u.searchParams);
    return json({ error: "ruta no reconocida", rutas: "estado | lectura | escritura (POST) | cierre (POST) | aviso (POST) | quotes | history" }, 404);
  } catch (e) {
    return json({ error: String((e as Error).message || e), served_at: ahora() }, 500);
  }
});
