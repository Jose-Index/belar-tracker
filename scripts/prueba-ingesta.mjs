// Prueba del cruce de capturas sin navegador: node scripts/prueba-ingesta.mjs
// Copia los módulos puros a una carpeta temporal y sustituye el cliente de Supabase por uno vacío.
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import assert from 'node:assert/strict'

const dir = mkdtempSync(join(tmpdir(), 'btp-'))
for (const f of ['ingesta-diff', 'posiciones-db', 'quotes', 'bloques', 'twr', 'fechas', 'cache', 'riesgo', 'tesis']) {
  let src
  try { src = readFileSync(new URL(`../src/lib/${f}.js`, import.meta.url), 'utf8') } catch { continue }
  writeFileSync(join(dir, f + '.js'), src.replace(/from '(\.\/[\w-]+)'/g, "from '$1.js'"))
}
writeFileSync(join(dir, 'supabase.js'), 'export const supabase = {}\n')
writeFileSync(join(dir, 'package.json'), '{"type":"module"}')
const { construirDiff } = await import(pathToFileURL(join(dir, 'ingesta-diff.js')))

const P = (id, ticker, broker, entry_date, entry_price, invested, current_value, bloque, extra = {}) =>
  ({ id, ticker, broker, entry_date, entry_price, invested, current_value, bloque, currency: 'USD', apalancamiento: 1, fuente: 'YO', ...extra })
const simbolos = [
  { ticker: 'VBTC.DE', display_name: 'VanEck Bitcoin ETN', aliases: [] },
  { ticker: 'BTC', display_name: 'Bitcoin', aliases: ['BITCOIN', 'BITCOIN ETN'] },
  { ticker: 'IGLN', display_name: 'iShares Physical Gold', aliases: [] },
  { ticker: 'SPXS', display_name: 'Invesco S&P 500 UCITS ETF Acc (Londres, USD)', aliases: [] },
]
const cap = (broker, tipo, e) => ({ est: 'ok', res: { tipo, extracciones: [{ broker, ...e }] } })
const ctx = { simbolos, desde: '2026-11-21', desdeCierres: '2026-11-14' }

// ── Caso del 29/11/2026: IBKR con compra añadida en IGLN y SPXS; VBTC.DE con cierres viejos en el historial ──
const positions = [
  P(64, 'BAMNB.AS', 'ibkr', '2026-10-19', 11.51, 555.77, 603.63, 'TESIS', { currency: 'EUR' }),
  P(73, 'BIIB', 'ibkr', '2026-11-03', 250.79, 752.38, 747.84, 'TESIS'),
  P(52, 'DGX', 'ibkr', '2026-09-21', 246.91, 1160.5, 1217.3, 'TESIS'),
  P(7, 'IGLN', 'ibkr', '2026-07-06', 80.37, 1546.62, 1321.62, 'ORO'),
  P(63, 'SPXS', 'ibkr', '2026-10-16', 15.61, 704.17, 639.27, 'SP500'),
  P(83, 'VBTC.DE', 'xtb', '2026-11-16', null, 1200.18, 1056.33, 'BTC_COMBO'),
]
const hist = [
  { broker: 'xtb', ticker: 'BTC', entry_date: '2026-09-21', closed_date: '2026-11-05', invested: 536.39, closed_value: 472.58 },
  { broker: 'xtb', ticker: 'BTC', entry_date: '2026-09-22', closed_date: '2026-11-05', invested: 541.27, closed_value: 472.58 },
]
const ibkrCartera = cap('ibkr', 'abiertas', { liquidez: 50.9, total_cuenta: 5513.18, posiciones: [
  { ticker: 'BAMNB', nombre: 'BAMNB.AS', invertido: 506.4, valor: 581.68, moneda: 'EUR' },
  { ticker: 'BIIB', invertido: 752.38, valor: 792.6 },
  { ticker: 'DGX', invertido: 1160.48, valor: 1211.79 },
  { ticker: 'IGLN', invertido: 1935.21, valor: 1738.55, gp: 196.66 },
  { ticker: 'SPXS', invertido: 1100.18, valor: 1055.81, gp: -44.37 },
] })
// La captura de las compras, leída como en la pantalla de José: un importe suelto, cada vez en un campo distinto.
const ibkrCompras = cap('ibkr', 'abiertas', { liquidez: null, total_cuenta: null, posiciones: [
  { ticker: 'IGLN', invertido: null, valor: 386.78, fecha_apertura: '2026-11-24' },
  { ticker: 'SPXS', invertido: 394.12, valor: null, fecha_apertura: '2026-11-24' },
] })
const xtb = cap('xtb', 'mixta', { liquidez: 91.33, total_cuenta: null,
  posiciones: [{ ticker: 'VBTC.DE', nombre: 'VanEck Bitcoin ETN', invertido: 1200.18, valor: 1084.84 }],
  cierres: [
    { ticker: 'VBTC.DE', nombre: 'VanEck Bitcoin ETN', volumen: 10, gp: -30, fecha_apertura: '2026-09-21', fecha_cierre: '2026-11-05', precio_apertura: 30, precio_cierre: 27 },
    { ticker: 'VBTC.DE', nombre: 'VanEck Bitcoin ETN', volumen: 9, gp: -33.81, fecha_apertura: '2026-09-21', fecha_cierre: '2026-11-05', precio_apertura: 30, precio_cierre: 27 },
    { ticker: 'VBTC.DE', nombre: 'VanEck Bitcoin ETN', volumen: 10, gp: -35, fecha_apertura: '2026-09-22', fecha_cierre: '2026-11-05', precio_apertura: 31, precio_cierre: 27 },
    { ticker: 'VBTC.DE', nombre: 'VanEck Bitcoin ETN', volumen: 9, gp: -33.69, fecha_apertura: '2026-09-22', fecha_cierre: '2026-11-05', precio_apertura: 31, precio_cierre: 27 },
  ] })
const fx = { USD: 1, EUR: 1.0939 }

for (const [nombre, items] of [['cartera primero', [ibkrCartera, ibkrCompras, xtb]], ['compras primero', [ibkrCompras, ibkrCartera, xtb]]]) {
  const d = construirDiff(items, positions, hist, fx, ctx)
  const up = t => d.updates.find(u => u.pos.ticker === t)
  const alta = t => d.nuevas.filter(n => n.ticker === t)
  // IGLN: el lote viejo conserva su invertido; la compra va como lote nuevo con fecha y tesis ORO.
  assert.equal(up('IGLN').invertido, 1546.62, nombre)
  assert.equal(up('IGLN').dudosa, false, nombre)
  assert.equal(alta('IGLN').length, 1, nombre)
  assert.equal(alta('IGLN')[0].invertido, 388.59, nombre)
  assert.equal(alta('IGLN')[0].entry_date, '2026-11-24', nombre)
  assert.equal(alta('IGLN')[0].bloque, 'ORO', nombre)
  assert.ok(Math.abs(up('IGLN').valor + alta('IGLN')[0].valor - 1738.55) < 0.011, nombre)
  assert.equal(up('SPXS').invertido, 704.17, nombre)
  assert.equal(alta('SPXS')[0].invertido, 396.01, nombre)
  assert.equal(alta('SPXS')[0].bloque, 'SP500', nombre)
  assert.ok(Math.abs(up('SPXS').valor + alta('SPXS')[0].valor - 1055.81) < 0.011, nombre)
  // Nada de más: ni altas repetidas ni invertidos que bailan con el cambio o por céntimos.
  assert.equal(d.nuevas.length, 2, nombre)
  assert.equal(up('BAMNB.AS').invertido, 555.77, nombre)
  assert.equal(up('DGX').invertido, 1160.5, nombre)
  // Cuadre de IBKR con el total de la captura (±0,5 %).
  const suma = d.updates.filter(u => u.pos.broker === 'ibkr').reduce((a, u) => a + u.valor, 0) + d.nuevas.filter(n => n.sel).reduce((a, n) => a + n.valor, 0) + 50.9
  assert.ok(Math.abs(suma - 5513.18) <= 5513.18 * 0.005, `${nombre}: cuadre ${suma}`)
  // VBTC.DE: los cuatro tramos del 05/11 ya están sellados (como BTC): ningún cierre nuevo y el lote del 16/11 sigue abierto.
  assert.equal(d.cierres.filter(c => !c.ya).length, 0, nombre)
  assert.equal(up('VBTC.DE').valor, 1084.84, nombre)
  assert.equal(d.faltantes.length, 0, nombre)
}

// ── Mismo historial pero con la fecha de apertura mal leída: no casa con lo sellado, y aun así NO cierra el lote del 16/11 ──
{
  const x2 = JSON.parse(JSON.stringify(xtb))
  for (const c of x2.res.extracciones[0].cierres) c.fecha_apertura = null
  const d = construirDiff([x2], positions, [], fx, ctx)
  const vivos = d.cierres.filter(c => !c.ya)
  assert.ok(vivos.every(c => !c.mapear && !c.sel), 'cierre viejo contra lote nuevo')
}

// ── Semana siguiente: ya hay dos lotes de IGLN y el bróker enseña el total → reparto por acciones, sin lote nuevo ──
{
  const pos2 = [P(7, 'IGLN', 'ibkr', '2026-07-06', 80.37, 1546.62, 1389, 'ORO'), P(90, 'IGLN', 'ibkr', '2026-11-24', 90.37, 388.59, 349.55, 'ORO')]
  const d = construirDiff([cap('ibkr', 'abiertas', { liquidez: 50.9, total_cuenta: null, posiciones: [{ ticker: 'IGLN', invertido: 1935.21, valor: 1800 }] })], pos2, [], fx, ctx)
  assert.equal(d.nuevas.length, 0)
  assert.equal(d.updates.length, 2)
  assert.ok(Math.abs(d.updates[0].valor + d.updates[1].valor - 1800) < 0.011)
  assert.ok(d.updates.every(u => Math.abs(u.invertido - u.pos.invested) < 0.01))
  // Y otra compra más sobre dos lotes, sin captura de la compra pero con G/P que cuadra: tercer lote, pide fecha.
  const d3 = construirDiff([cap('ibkr', 'abiertas', { liquidez: 50.9, total_cuenta: null, posiciones: [{ ticker: 'IGLN', invertido: 2335.21, valor: 2200, gp: -135.21 }] })], pos2, [], fx, ctx)
  assert.equal(d3.nuevas.length, 1)
  assert.equal(d3.nuevas[0].invertido, 400)
  assert.equal(d3.nuevas[0].entry_date, '')
  assert.ok(Math.abs(d3.updates.reduce((a, u) => a + u.valor, 0) + d3.nuevas[0].valor - 2200) < 0.011)
}

// ── Invertido leído mayor sin ninguna prueba (dígito mal leído): no se inventa un lote, se marca para revisar ──
{
  const d = construirDiff([cap('ibkr', 'abiertas', { liquidez: 1, total_cuenta: null, posiciones: [{ ticker: 'BIIB', invertido: 852.38, valor: 792.6 }] })], positions, [], fx, ctx)
  const u = d.updates.find(x => x.pos.ticker === 'BIIB')
  assert.equal(d.nuevas.length, 0)
  assert.equal(u.dudosa, true); assert.equal(u.invertido, 752.38); assert.equal(u.valor, 792.6)
}

// ── Alta normal: tesis por defecto, sin "clase" ──
{
  const d = construirDiff([cap('etoro', 'abiertas', { liquidez: 0.08, total_cuenta: null, posiciones: [{ ticker: 'SON.LS', invertido: 767.33, valor: 805.78, fecha_apertura: '2026-11-24' }] })], positions, [], fx, ctx)
  assert.equal(d.nuevas[0].bloque, 'TESIS'); assert.equal(d.nuevas[0].clase, undefined)
}
// ── La compra ejecutada en dos partes (IGLN 29/11/2026: 35,18 + 353,33) ──
{
  const dos = cap('ibkr', 'abiertas', { liquidez: null, total_cuenta: null, posiciones: [
    { ticker: 'IGLN', invertido: 35.18, valor: null, fecha_apertura: '2026-11-24' },
    { ticker: 'IGLN', invertido: 353.33, valor: null, fecha_apertura: '2026-11-24' },
    { ticker: 'SPXS', invertido: 394.12, valor: null, fecha_apertura: '2026-11-24' },
  ] })
  const d = construirDiff([ibkrCartera, dos], positions, hist, fx, ctx)
  const ig = d.nuevas.filter(n => n.ticker === 'IGLN')
  assert.equal(d.nuevas.length, 2); assert.equal(ig.length, 1)
  assert.equal(ig[0].invertido, 388.59); assert.equal(ig[0].entry_date, '2026-11-24'); assert.equal(ig[0].sel, true)
  assert.equal(d.updates.find(u => u.pos.ticker === 'IGLN').dudosa, false)
}
console.log('prueba-ingesta: todo correcto')
