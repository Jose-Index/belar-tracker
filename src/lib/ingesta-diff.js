// BTP · cruce de lo leído en las capturas con lo que hay en la base (29/11/2026: sacado de IngestaIA.jsx para
// poder probarlo sin navegador: `node scripts/prueba-ingesta.mjs`). Funciones puras: no leen ni escriben nada.
import { motivoPropuesto, fechaLocalISO } from './posiciones-db'
import { resolverSimbolo, simbolosDe, variantes } from './quotes'
import { bloqueDe, bloquePorDefecto } from './bloques'

export const diasAntes = (iso, n) => { const d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() - n); return d.toISOString().slice(0, 10) }
const tipoDe = x => x.tipo || x.res?.tipo || ''

// % sobre el precio (no sobre el importe): en un CFD x2 el importe se mueve el doble.
export const pctLev = (inv, val, lev) => Number(inv) > 0 && val != null && Number.isFinite(Number(val))
  ? (Number(val) / Number(inv) - 1) * 100 / (Number(lev) || 1) : null

// Abiertas de varias capturas: una extracción por broker, sin filas repetidas
// (capturas solapadas al hacer scroll) y con la liquidez que aparezca.
function juntarAbiertas(exs) {
  const por = new Map()
  for (const e of exs) {
    if (!e.broker) continue
    const acc = por.get(e.broker) || { broker: e.broker, liquidez: null, total_cuenta: null, posiciones: [], _k: new Set() }
    if (e.liquidez != null) acc.liquidez = e.liquidez
    if (e.total_cuenta != null) acc.total_cuenta = e.total_cuenta
    for (const r of e.posiciones || []) {
      // Misma fila en dos capturas: mismo ticker e invertido (el valor puede variar unos céntimos entre capturas).
      const k = `${String(r.ticker || r.nombre || '').toUpperCase()}|${r.invertido ?? r.valor ?? ''}`
      if (acc._k.has(k)) continue
      acc._k.add(k); acc.posiciones.push(r)
    }
    por.set(e.broker, acc)
  }
  // Fila agrupada + lotes desplegados del mismo valor (XTB, 24/10/2026: una captura con "BTC" total y otra con
  // sus dos lotes): la agrupada sobra si su invertido es la suma de los demás; los lotes mandan.
  for (const acc of por.values()) {
    const grupos = new Map()
    for (const r of acc.posiciones) {
      const t = String(r.ticker || r.nombre || '').toUpperCase()
      grupos.set(t, [...(grupos.get(t) || []), r])
    }
    const fuera = new Set()
    for (const filas of grupos.values()) {
      if (filas.length < 3) continue
      for (const r of filas) {
        const resto = filas.filter(x => x !== r && !fuera.has(x))
        const suma = resto.reduce((a, x) => a + (Number(x.invertido) || 0), 0)
        const sumaV = resto.reduce((a, x) => a + (Number(x.valor) || 0), 0)
        const igual = (x, y) => x != null && y > 0 && Math.abs(Number(x) - y) <= Math.max(1, y * 0.005)
        // La agrupada se reconoce por su invertido = suma de invertidos o, si la IA la leyó mal (25/10/2026:
        // "BTC" con el valor total puesto como invertido), por cualquiera de sus importes = suma de valores.
        if (resto.length >= 2 && (igual(r.invertido, suma) || igual(r.valor, sumaV) || igual(r.invertido, sumaV))) fuera.add(r)
      }
    }
    acc.posiciones = acc.posiciones.filter(r => !fuera.has(r))
  }
  return [...por.values()].map(({ _k, ...x }) => x)
}

// Fecha leída con el año mal (24/10/2026: "2024" donde ponía 2026): si cae fuera de [desde, hoy], se prueba
// el mismo día y mes en este año y en el anterior.
function arreglarAnio(f, desde, hoy) {
  if (!f || (f >= desde && f <= hoy)) return f
  const y = Number(hoy.slice(0, 4))
  for (const a of [y, y - 1]) { const g = a + f.slice(4); if (g >= desde && g <= hoy) return g }
  return f
}

// `override`: broker forzado por José. La deducción de la IA falla (xStation con tema
// claro se confunde con IBKR) y un broker mal puesto no casa ninguna posición: propone
// altas de todo y cierres de todo lo del otro broker. Por eso es corregible aquí mismo,
// sin volver a pasar las capturas por la IA.
export function construirDiff(items, positions, hist, fx = { USD: 1 }, ctx = {}) {
  const { simbolos = [] } = ctx
  const updates = [], nuevas = [], liq = {}, totales = {}, sinLiq = [], extras = []
  const vistos = new Set()
  // Cada captura con su broker (el corregido por José, si lo hay). Las abiertas de un mismo
  // broker se juntan y se quitan las filas repetidas (capturas solapadas al hacer scroll).
  // 'mixta' (08/11/2026): una sola captura con los dos paneles (xStation: posiciones abiertas + historial).
  // Cuenta como abiertas Y como historial. Una de solo historial nunca cuenta como abiertas (daría por
  // desaparecido todo lo del broker).
  const deTipo = t => items.filter(x => x.est === 'ok' && (tipoDe(x) === t || tipoDe(x) === 'mixta'))
    .flatMap(x => (x.res.extracciones || []).map(e => ({ ...e, broker: x.broker || e.broker })))
  const extracciones = juntarAbiertas(deTipo('abiertas'))
  const brokersEnCaptura = new Set(extracciones.map(x => x.broker))
  for (const ex of extracciones) {
    if (ex.liquidez != null) liq[ex.broker] = ex.liquidez
    else sinLiq.push(ex.broker)
    if (ex.total_cuenta != null && Number.isFinite(Number(ex.total_cuenta))) totales[ex.broker] = Number(ex.total_cuenta)
    // 29/11/2026 · Más filas de un valor que lotes hay en BTP (IBKR: la fila de cartera con el total de IGLN y,
    // en otra captura, la compra del día): primero la fila grande (el total), después las demás, que son compras
    // sueltas o repeticiones. Así el total nunca se queda como "alta" y la compra como "actualización".
    const tickerDe = r => resolverSimbolo([r.ticker, r.nombre].filter(Boolean), simbolos) || String(r.ticker || r.nombre || '').toUpperCase()
    const tam = r => r.compra ? -1 : Math.max(Number(r.invertido) || 0, Number(r.valor) || 0)
    const nFilas = {}
    for (const r of ex.posiciones || []) { const t = tickerDe(r); nFilas[t] = (nFilas[t] || 0) + 1 }
    const nLotes = t => positions.filter(p => p.broker === ex.broker && p.ticker.toUpperCase() === t).length
    const grupos = new Map()
    for (const r of ex.posiciones || []) { const t = tickerDe(r); grupos.set(t, [...(grupos.get(t) || []), r]) }
    const filasOrd = [...grupos].flatMap(([t, rs]) => nFilas[t] > nLotes(t) && nLotes(t) > 0 ? [...rs].sort((x, y) => tam(y) - tam(x)) : rs)
    for (const r0 of filasOrd) {
      // Fila en otra divisa: a USD antes de nada (BTP guarda todo en dólares).
      const mon = String(r0.moneda || 'USD')
      const k = mon.toUpperCase() === 'USD' ? 1 : fx[mon] ?? fx[mon.toUpperCase()] ?? null
      const aUsd = v => v == null || k == null ? v : Math.round(Number(v) * k * 100) / 100
      const r = k === 1 ? r0 : { ...r0, invertido: aUsd(r0.invertido), valor: aUsd(r0.valor), gp: aUsd(r0.gp),
        divisa: { moneda: mon, fx: k, invertido: r0.invertido, valor: r0.valor } }
      const textos = [r.ticker, r.nombre].filter(Boolean)
      // El nombre de pantalla se resuelve al símbolo canónico por ticker,
      // aliases y display_name (XTB escribe "Micron" o "MU.US" donde BTP tiene "MU").
      const canon = resolverSimbolo(textos, simbolos)
      const t = canon || (r.ticker || r.nombre || '').toUpperCase()
      // Sin fila en symbols no hay alias que valga: se compara el ticker de la
      // posición con las variantes del texto (quita el sufijo de mercado: MU.US → MU).
      const vars = new Set(textos.flatMap(variantes))
      // Mismo ticker varias veces en el mismo broker (BTC en XTB: Táctica y Combo MA200, 01/10/2026):
      // cada lote va a la posición aún no vista con el invertido más cercano.
      const mismos = positions.filter(p => p.broker === ex.broker && p.ticker.toUpperCase() === t && !vistos.has(p.id))
      const cerca = p => r.invertido == null ? 0 : Math.abs(Number(p.invested) - r.invertido)
      // Varios lotes del mismo valor y la captura los trae AGRUPADOS en una sola fila
      // (XTB enseña "Micron" con el total si no se despliega, 04/10/2026): el invertido
      // leído es la suma de los lotes. Cada lote conserva su invertido y el valor se
      // reparte por acciones (invertido / precio de entrada; sin precio, por invertido).
      if (mismos.length > 1) {
        const suma = mismos.reduce((a, p) => a + Number(p.invested), 0)
        const esSuma = x => x != null && Math.abs(x - suma) <= Math.max(1, suma * 0.005)
        const algunLote = x => x != null && mismos.some(p => Math.abs(Number(p.invested) - x) < 0.01)
        let { invertido: invR, valor: valR } = r
        if (!esSuma(invR) && esSuma(valR) && !algunLote(invR)) { const tmp = invR; invR = valR; valR = tmp }
        // Total mayor que la suma de los lotes de BTP: hay una compra más (lote nuevo, se resuelve al final).
        if (invR != null && valR != null && invR > suma * 1.02 && invR - suma > 5 && !algunLote(invR)) {
          const ups = mismos.map(p => { vistos.add(p.id); return { pos: p, invertido: Number(p.invested), valor: null, sel: true, curado: false, permutado: false, dudosa: false, textos, canon: !!canon, repartido: mismos.length } })
          ups[0].ampl = { dif: Math.round((invR - suma) * 100) / 100, total: invR, valorTotal: valR, unidades: Number(r.unidades) || null,
            cuadra: r.gp != null && (Math.abs(invR + r.gp - valR) <= 0.05 || Math.abs(invR - r.gp - valR) <= 0.05), ups }
          updates.push(...ups)
          continue
        }
        if (esSuma(invR) && !algunLote(invR)) {
          // Por acciones solo si TODOS los lotes tienen precio de entrada (si no, se mezclarían acciones con dólares).
          const conPrecio = mismos.every(p => Number(p.entry_price) > 0)
          const acc = p => conPrecio ? Number(p.invested) / Number(p.entry_price) : Number(p.invested)
          const tot = mismos.reduce((a, p) => a + acc(p), 0)
          let resto = valR
          mismos.forEach((p, i) => {
            vistos.add(p.id)
            let v = null
            if (valR != null) {
              v = i === mismos.length - 1 ? Math.round(resto * 100) / 100 : Math.round(valR * acc(p) / tot * 100) / 100
              resto -= v
            }
            updates.push({ pos: p, invertido: Number(p.invested), valor: v, sel: true, curado: false, permutado: false, dudosa: false, textos, canon: !!canon, repartido: mismos.length })
          })
          continue
        }
      }
      const pos = (mismos.length > 1 ? [...mismos].sort((x, y) => cerca(x) - cerca(y))[0] : mismos[0])
        || positions.find(p => p.broker === ex.broker && p.ticker.toUpperCase() === t && !vistos.has(p.id))
        || positions.find(p => p.broker === ex.broker && !canon && vars.has(p.ticker.toUpperCase()))
        || positions.find(p => p.broker === ex.broker && !canon && (
          (r.nombre && r.nombre.toUpperCase().includes(p.ticker.toUpperCase())) ||
          p.ticker.toUpperCase().includes(t)
        ))
      // ─── Verificación de importes ───────────────────────────────────────
      // El G/P de los brokers NO es fiable para decidir qué es invertido y qué es
      // valor: IBKR lo devuelve con el signo cambiado, y con el signo al revés una
      // lectura correcta es idéntica a una permutada (incidente 08/08: se permutaron
      // tres posiciones que estaban bien). Así que el G/P ya no decide nada: solo
      // avisa. Quien manda es el invertido que ya está en BD.
      let { invertido, valor, gp } = r
      let curado = false, permutado = false, dudosa = false
      // Tres lecturas para un mismo importe (25/10/2026: MATX "655,53" donde ponía 555,53; BTC de eToro con
      // el "P/L Diario" como G/P): valor leído, invertido + G/P e invertido × (1 + G/P %). Manda la pareja que cuadra.
      const esCopy = simbolos.find(x => x.ticker.toUpperCase() === t)?.asset_type === 'copy'
      // Solo se corrige el valor si se aparta >1 % del invertido de las otras dos lecturas, que coinciden entre sí
      // (un dígito mal leído). Copy traders fuera: su "Valor Neto" incluye efectivo y comisiones (no es inv + G/P).
      const pctF = Number(r.gp_pct)
      if (!esCopy && invertido > 0 && r.gp_pct != null && Number.isFinite(pctF)) {
        const vP = invertido * (1 + pctF / 100), tol = Math.max(0.5, invertido * 0.003)
        const vG = gp != null ? invertido + gp : null
        if (valor == null) { valor = Math.round((vG ?? vP) * 100) / 100; curado = true }
        else if (Math.abs(valor - vP) > invertido * 0.01 && vG != null && Math.abs(vG - vP) <= tol) { valor = Math.round(vG * 100) / 100; curado = true }
      }
      // Reconciliación tolerante al signo del G/P: solo sirve para marcar dudas.
      const reconcilia = gp == null || invertido == null || valor == null ||
        Math.abs(invertido + gp - valor) <= 0.05 || Math.abs(invertido - gp - valor) <= 0.05

      if (pos && vistos.has(pos.id)) continue  // nunca dos actualizaciones para la misma posición
      // Fila de más de un valor que ya está en BTP con todos sus lotes vistos, o fila marcada como compra del día:
      // no es una posición nueva. Se guarda; después da la fecha (y las acciones) de un lote añadido o queda
      // como "fila repetida", sin marcar (antes salía como alta y se contaba dos veces: IBKR +753 $, 29/11/2026).
      const yaEsta = positions.some(p => p.broker === ex.broker && p.ticker.toUpperCase() === t)
      if ((!pos && yaEsta) || (r.compra && yaEsta)) {
        extras.push({ r, broker: ex.broker, t, importe: invertido ?? valor, textos, usada: false })
        continue
      }
      if (pos) {
        vistos.add(pos.id)
        const invBD = Number(pos.invested)
        const leidoInv = invertido != null && Math.abs(invertido - invBD) < 0.01
        const leidoVal = valor != null && Math.abs(valor - invBD) < 0.01
        if (!esCopy && !leidoInv && leidoVal) {
          // El "valor" leído coincide al céntimo con el invertido que ya tenemos y el
          // "invertido" leído es otro: vienen permutados. El invertido no cambia solo.
          const tmp = invertido; invertido = valor; valor = tmp; permutado = true
        } else if (!esCopy && !leidoInv && !reconcilia) {
          // Ni cuadra con el invertido de BD ni con el G/P: se marca, no se toca.
          dudosa = true
        }
        if (r.divisa && r.divisa.fx == null) dudosa = true
        // El invertido no baila con el cambio del día ni por céntimos (BAMNB en EUR cambiaba cada semana).
        if (!permutado && invertido != null && Math.abs(invertido - invBD) <= (r.divisa ? invBD * 0.05 : Math.max(0.5, invBD * 0.001))) { invertido = invBD; dudosa = false }
        // ¿Compra añadida? El invertido leído supera al de BTP: candidato a lote nuevo (se decide al final,
        // cuando ya se conocen las filas de compra).
        const ampl = !esCopy && !permutado && invertido != null && valor != null && invertido > invBD * 1.02 && invertido - invBD > 5
          ? { dif: Math.round((invertido - invBD) * 100) / 100, total: invertido, valorTotal: valor, unidades: Number(r.unidades) || null, cuadra: gp != null && reconcilia } : null
        const up = { pos, invertido, valor, sel: true, curado, permutado, dudosa, textos, canon: !!canon, divisa: r.divisa || null, ampl }
        if (ampl) ampl.ups = [up]
        updates.push(up)
      } else {
        // Tesis (una de las diez estrategias) elegible en la propia revisión; por defecto, la que toca por ticker.
        // entry_date: de la captura si la trae; si no, hay que ponerla a mano.
        // Nombre no reconocido (p. ej. "XRP" leído donde ponía RR.L, 01/10/2026): si en el mismo
        // broker hay una posición aún no vista con el MISMO invertido al céntimo, casi seguro es
        // ella; se propone el mapeo ya elegido y el nombre leído NO se aprende como alias.
        const porImporte = invertido != null && positions.find(p => p.broker === ex.broker && !vistos.has(p.id)
          && !nuevas.some(n => n.mapear === String(p.id)) && Math.abs(Number(p.invested) - invertido) < 0.01)
        nuevas.push({
          ...r, ticker: canon || r.ticker || r.nombre, broker: ex.broker,
          invertido, valor, permutado, divisa: r.divisa || null,
          sel: true, bloque: bloquePorDefecto({ ticker: canon || r.ticker || r.nombre }), fuente: 'YO',
          mapearAuto: porImporte ? String(porImporte.id) : '',
          entry_date: /^\d{4}-\d{2}-\d{2}$/.test(r.fecha_apertura || '') ? r.fecha_apertura : '',
          deCaptura: /^\d{4}-\d{2}-\d{2}$/.test(r.fecha_apertura || ''),
          mapear: porImporte ? String(porImporte.id) : '', textos,
        })
      }
    }
  }
  // ── Lotes añadidos (29/11/2026) ──
  // Una compra más de un valor que ya está en cartera es OTRA fila en BTP (un apunte por entrada). El bróker
  // enseña el total; BTP conserva el lote que tenía con su invertido y da de alta el nuevo con la diferencia.
  // Se acepta solo con prueba: una fila de compra por ese importe (±3 %) o un total que cuadra con su G/P.
  const r2 = x => Math.round(x * 100) / 100
  for (const u of updates) {
    const a = u.ampl
    if (!a) continue
    const exs = extras.filter(e => !e.usada && e.broker === u.pos.broker && e.t === u.pos.ticker.toUpperCase() && e.importe != null)
      .sort((x, y) => Math.abs(x.importe - a.dif) - Math.abs(y.importe - a.dif))
    const cerca = x => Math.abs(x - a.dif) <= Math.max(2, a.dif * 0.03)
    // Una fila de compra por ese importe o, si el bróker ejecutó la orden en varias partes (IGLN 29/11/2026:
    // 35,18 + 353,33), todas las filas de compra de ese valor sumadas.
    const partes = exs[0] && cerca(exs[0].importe) ? [exs[0]] : exs.length > 1 && cerca(exs.reduce((s, e) => s + e.importe, 0)) ? exs : []
    const uPartes = partes.length && partes.every(e => Number(e.r.unidades) > 0) ? partes.reduce((s, e) => s + Number(e.r.unidades), 0) : null
    const fechas = partes.map(e => e.r.fecha_apertura).filter(f => /^\d{4}-\d{2}-\d{2}$/.test(f || '')).sort()
    const compra = partes.length ? { r: { unidades: uPartes, fecha_apertura: fechas[0] || '' } } : null
    const viejos = a.ups, invViejo = viejos.reduce((s, x) => s + Number(x.pos.invested), 0)
    // Reparto del valor por acciones (las de los lotes viejos = invertido / precio de entrada, solo en dólares; o
    // las de la compra) frente al total de la fila. Sin acciones fiables, por coste.
    const enUsd = viejos.every(x => !x.pos.currency || x.pos.currency === 'USD')
    const conPrecio = enUsd && viejos.every(x => Number(x.pos.entry_price) > 0)
    const acc = x => conPrecio ? Number(x.pos.invested) / Number(x.pos.entry_price) : Number(x.pos.invested)
    const sViejo = conPrecio ? viejos.reduce((s, x) => s + acc(x), 0) : null
    const hayLote = !!compra || a.cuadra
    const U = a.unidades, uCompra = Number(compra?.r.unidades) || null
    let k = hayLote ? invViejo / a.total : 1, porAcciones = false   // parte del valor que es de los lotes viejos
    if (hayLote && U > 0 && uCompra > 0 && uCompra < U) { k = 1 - uCompra / U; porAcciones = true }
    else if (hayLote && U > 0 && sViejo > 0 && sViejo < U) { k = sViejo / U; porAcciones = true }
    const vViejo = r2(a.valorTotal * k), vNuevo = r2(a.valorTotal - vViejo)
    const tot = viejos.reduce((s, x) => s + acc(x), 0)
    let resto = vViejo
    viejos.forEach((x, i) => {
      const v = i === viejos.length - 1 ? r2(resto) : r2(vViejo * acc(x) / tot)
      resto -= v
      Object.assign(x, { invertido: Number(x.pos.invested), valor: v, dudosa: false, lote: hayLote })
    })
    // Sin prueba (ni fila de compra por ese importe ni total que cuadre con su G/P): no se inventa un lote.
    // El valor se actualiza, el invertido no se toca y la fila queda marcada para que José la mire.
    if (!hayLote) { Object.assign(viejos[0], { dudosa: true, invLeido: a.total }); continue }
    for (const e of partes) e.usada = true
    const accNuevo = uCompra || (porAcciones ? U * (1 - k) : null)
    const fecha = compra && /^\d{4}-\d{2}-\d{2}$/.test(compra.r.fecha_apertura || '') ? compra.r.fecha_apertura : ''
    nuevas.push({
      ticker: u.pos.ticker, broker: u.pos.broker, invertido: a.dif, valor: vNuevo, permutado: false, divisa: null,
      sel: true, bloque: bloqueDe(u.pos), fuente: u.pos.fuente || 'YO', apalancamiento: u.pos.apalancamiento || 1,
      loteDe: u.pos.id, porAcciones, entry_price: enUsd && accNuevo > 0 ? Math.round(a.dif / accNuevo * 10000) / 10000 : null,
      mapearAuto: '', mapear: '', entry_date: fecha, deCaptura: !!fecha, textos: u.textos,
    })
  }
  // Filas de más que no explican ningún lote: a la vista, pero sin marcar (no suman al cuadre).
  for (const e of extras) if (!e.usada) nuevas.push({
    ...e.r, ticker: e.t, broker: e.broker, invertido: e.r.invertido ?? null, valor: e.r.valor ?? null, permutado: false, divisa: e.r.divisa || null,
    sel: false, repetida: true, bloque: bloquePorDefecto({ ticker: e.t }), fuente: 'YO', mapearAuto: '', mapear: '',
    entry_date: /^\d{4}-\d{2}-\d{2}$/.test(e.r.fecha_apertura || '') ? e.r.fecha_apertura : '',
    deCaptura: /^\d{4}-\d{2}-\d{2}$/.test(e.r.fecha_apertura || ''), textos: e.textos,
  })

  const cierres = cruzarCierres(deTipo('cerradas'), positions, hist, vistos, ctx)
  const faltantes = positions
    .filter(p => brokersEnCaptura.has(p.broker) && !vistos.has(p.id))
    // Sin dato de cierre: desmarcado por defecto (se cerraría con el valor de la última captura).
    // Sin dato: NO se decide sola (25/10/2026). José dice si sigue abierta (no salía en la captura) o si cerró, y entonces fecha, importe y motivo.
    .map(p => ({ pos: p, sel: false, decision: '', fecha: '', importe: '', motivo: motivoPropuesto(p, pctLev(p.invested, p.current_value, p.apalancamiento)) || 'xSL' }))
  return { updates, nuevas, faltantes, cierres, liq, totales, sinLiq: [...new Set(sinLiq)].filter(b => liq[b] == null) }
}

// Cierres leídos del historial del broker → posición abierta que cierran, motivo por SL/TP,
// y fuera lo que ya está en el histórico de BTP o es antiguo (el historial enseña meses).
// 08/11/2026: el historial de XTB trae UNA fila por lote y por tramo (MU: lote 27/07 en dos tramos + lote 04/08;
// JCI: 0,3 el 05/11 y 5 el 06/11; VBTC.DE: dos lotes). Antes cada fila casaba con una sola posición y el resto
// quedaba como "no aparece". Ahora: 1) se leen todas las filas; 2) cada fila va a su lote por fecha de apertura
// (o al único lote abierto de ese valor); 3) los tramos de un mismo lote se suman en un solo cierre. Si el lote
// ya no está abierto en la captura, se cierra entero: invertido de BTP + suma de G/P del broker.
export function cruzarCierres(extracciones, positions, hist, vistos, ctx = {}) {
  const { simbolos = [], desde = null } = ctx
  const desdeCierres = ctx.desdeCierres || diasAntes(fechaLocalISO(), 21)
  const filas = [], claves = new Set(), usados = new Set(), crudas = []
  const esFecha = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '')
  const hoy = fechaLocalISO()
  // ── 1) Lectura fila a fila ──
  for (const ex of extracciones) {
    for (const c of ex.cierres || []) {
      const broker = ex.broker
      const textos = [c.ticker, c.nombre].filter(Boolean)
      const canon = resolverSimbolo(textos, simbolos)
      const t = (canon || c.ticker || c.nombre || '?').toUpperCase()
      const vars = new Set(textos.flatMap(variantes))
      const gp = c.gp != null && Number.isFinite(Number(c.gp)) ? Number(c.gp) : null
      const invertido = c.invertido ?? (c.valor_cierre != null && gp != null ? c.valor_cierre - gp : null)
      let valorCierre = c.valor_cierre ?? (c.invertido != null && gp != null ? c.invertido + gp : null)
      // El % de la fila (columna del broker) desempata una cifra mal leída (24/10/2026: SSL +194,40 leído 154,40):
      // si invertido × (1 + %) no cuadra con el valor leído, manda el %.
      const pctB = Number(c.gp_pct)
      let corregidoPct = false
      if (invertido > 0 && Number.isFinite(pctB) && c.gp_pct != null) {
        const vPct = Math.round(invertido * (1 + pctB / 100) * 100) / 100
        if (valorCierre == null || Math.abs(vPct - valorCierre) > Math.max(0.3, invertido * 0.0008)) { valorCierre = vPct; corregidoPct = true }
      }
      let fecha = esFecha(c.fecha_cierre) ? c.fecha_cierre : ''
      let fApert = esFecha(c.fecha_apertura) ? c.fecha_apertura : ''
      // Fechas cruzadas (la IA tomó la de apertura por la de cierre, 24/10/2026): el cierre es la posterior.
      if (fecha && fApert && fecha < fApert) { const tmp = fecha; fecha = fApert; fApert = tmp }
      fecha = arreglarAnio(fecha, diasAntes(hoy, 400), hoy)
      if (fApert) fApert = arreglarAnio(fApert, diasAntes(hoy, 3650), fecha || hoy)
      // Clave con volumen y precios: dos tramos del mismo lote el mismo día no son "la misma fila repetida".
      const clave = `${broker}|${t}|${fecha}|${fApert}|${invertido == null ? '' : Math.round(invertido * 100)}|${c.volumen ?? ''}|${c.precio_cierre ?? ''}|${gp ?? ''}`
      if (claves.has(clave)) continue  // la misma fila en dos capturas solapadas
      claves.add(clave)
      // Mismo activo con dos tickers en BTP (VBTC.DE sellado como BTC, 14/11/2026): cuentan todos los que casan.
      const equiv = new Set(simbolosDe(textos, simbolos))
      const mismoTicker = tk => { const u = String(tk || '').toUpperCase(); return u === t || vars.has(u) || equiv.has(u) }
      const casa = tol => h => h.broker === broker && mismoTicker(h.ticker) && (!fecha || h.closed_date === fecha) &&
        (invertido == null || Math.abs(Number(h.invested) - invertido) <= Math.max(1, Math.abs(invertido) * tol))
      let ya = hist.some(casa(0.005)) || (invertido != null && hist.some(h => h.broker !== broker && mismoTicker(h.ticker) &&
        !!fecha && h.closed_date === fecha && Math.abs(Number(h.invested) - invertido) <= Math.max(1, Math.abs(invertido) * 0.005)))
      // Ya sellado pero con OTRA fecha (mismo broker, ticker, invertido y valor de cierre): no es un cierre nuevo,
      // es el mismo con la fecha mal guardada. Se marca como ya registrado y se propone corregir la fecha.
      let corrige = null
      if (!ya && fecha && invertido != null && valorCierre != null) {
        const h = hist.find(h => h.broker === broker && mismoTicker(h.ticker) && h.closed_date !== fecha &&
          Math.abs(Number(h.invested) - invertido) <= Math.max(1, Math.abs(invertido) * 0.005) &&
          Math.abs(Number(h.closed_value) - valorCierre) <= Math.max(1, Math.abs(valorCierre) * 0.01))
        if (h) { ya = true; corrige = { id: h.id, de: h.closed_date, a: fecha, sel: true } }
      }
      // Tramo de un lote ya sellado (08/11/2026): el histórico guarda el lote entero (SBLK: 6 + 23 acc. = un cierre),
      // así que un tramo suelto no casa por invertido. Casa por lote: misma apertura y cierre en esa fecha o después.
      if (!ya && fecha) ya = hist.some(h => h.broker === broker && mismoTicker(h.ticker) &&
        (fApert ? h.entry_date === fApert && h.closed_date >= fecha && h.closed_date <= diasAntes(fecha, -10) : h.closed_date === fecha && invertido == null))
      // Mismo cierre con OTRO ticker en BTP (29/11/2026: los VBTC.DE del 05/11 están sellados como "BTC" y se
      // volvían a pedir): mismo broker, misma apertura y mismo cierre es el mismo lote, se llame como se llame.
      if (!ya && fecha && fApert) ya = hist.some(h => h.broker === broker && h.entry_date === fApert && h.closed_date === fecha)
      crudas.push({ c, broker, textos, t, mismoTicker, gp, invertido, valorCierre, corregidoPct, fecha, fApert, ya, corrige })
    }
  }
  // ── 2) Cada fila a su lote ──
  // Ya sellado en BTP (todo un cierre anterior con el mismo invertido) → no participa.
  const vivas = crudas.filter(r => !r.ya)
  const grupos = new Map()
  for (const r of vivas) { const k = r.broker + '|' + r.t; if (!grupos.has(k)) grupos.set(k, []); grupos.get(k).push(r) }
  const asignadas = new Map()   // pos.id → [filas]
  const sueltas = []
  for (const rs of grupos.values()) {
    const { broker, mismoTicker } = rs[0]
    // Lotes candidatos: abiertos en BTP con ese valor y broker; primero los que YA NO salen en la captura de abiertas.
    const cand = positions.filter(p => p.broker === broker && mismoTicker(p.ticker))
    const fuera = cand.filter(p => !vistos.has(p.id))
    const lotes0 = fuera.length ? fuera : cand
    const aLote = new Map()
    for (const r of rs) {
      // Una línea del historial no puede cerrar un lote que se abrió DESPUÉS de ese cierre, ni uno abierto más
      // tarde que la apertura de la línea (29/11/2026: cierres de VBTC.DE del 05/11 propuestos contra el lote
      // del 16/11, que sigue abierto). Esas líneas quedan como "solo histórico".
      const lotes = lotes0.filter(x => !x.entry_date || ((!r.fecha || x.entry_date <= r.fecha) && (!r.fApert || x.entry_date <= diasAntes(r.fApert, -3))))
      let p = null
      if (lotes.length === 1) p = lotes[0]
      else if (lotes.length > 1) {
        p = (r.fApert && lotes.find(x => x.entry_date === r.fApert)) ||
          (r.invertido != null ? [...lotes].sort((x, y) => Math.abs(Number(x.invested) - r.invertido) - Math.abs(Number(y.invested) - r.invertido))[0] : null)
        // Varios lotes y una sola fila que es su SUMA (el broker o la IA los juntó): se reparte después.
        if (rs.length === 1 && r.invertido != null && !lotes.some(x => x.entry_date === r.fApert)) {
          const suma = lotes.reduce((a, x) => a + Number(x.invested), 0)
          if (Math.abs(suma - r.invertido) <= Math.max(1, suma * 0.01)) p = { reparto: lotes }
        }
      }
      if (!p) { sueltas.push(r); continue }
      if (p.reparto) {
        const acc = x => Number(x.entry_price) > 0 ? Number(x.invested) / Number(x.entry_price) : Number(x.invested)
        const tot = p.reparto.reduce((a, x) => a + acc(x), 0)
        for (const x of p.reparto) {
          const k = acc(x) / tot
          const parte = { ...r, invertido: Number(x.invested), gp: r.gp != null ? r.gp * k : (r.valorCierre != null ? (r.valorCierre - r.invertido) * k : null), repartido: p.reparto.length }
          parte.valorCierre = parte.gp != null ? Number(x.invested) + parte.gp : null
          if (!aLote.has(x.id)) aLote.set(x.id, []); aLote.get(x.id).push(parte)
        }
        continue
      }
      if (!aLote.has(p.id)) aLote.set(p.id, []); aLote.get(p.id).push(r)
    }
    for (const [id, l] of aLote) asignadas.set(id, l)
  }
  // ── 3) Un cierre por lote (tramos sumados) ──
  const r2 = x => Math.round(x * 100) / 100
  const salida = []
  for (const [id, rs] of asignadas) {
    const pos = positions.find(p => p.id === id)
    usados.add(pos.id)
    const base = [...rs].sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)))[0]
    const sigueAbierta = vistos.has(pos.id)
    const todosGp = rs.every(r => r.gp != null)
    const sumGp = rs.reduce((a, r) => a + (r.gp ?? 0), 0)
    const sumInv = rs.every(r => r.invertido != null) ? rs.reduce((a, r) => a + r.invertido, 0) : null
    const sumVal = rs.every(r => r.valorCierre != null) ? rs.reduce((a, r) => a + r.valorCierre, 0) : null
    let invertido = sumInv, valorCierre = sumVal, porGp = false
    if (!sigueAbierta) {
      // El lote ya no está abierto: se cierra ENTERO. Invertido de BTP; valor = invertido + G/P real del broker
      // (el historial de XTB no trae "valor de apertura" y en VBTC.DE los precios van en euros).
      const inv = Number(pos.invested)
      if (todosGp) { invertido = inv; valorCierre = r2(inv + sumGp); porGp = rs.length > 1 || base.invertido == null || Math.abs(base.invertido - inv) > Math.max(1, inv * 0.005) }
      else if (sumInv != null && sumVal != null && Math.abs(sumInv - inv) <= Math.max(1, inv * 0.01)) { invertido = inv; valorCierre = r2(inv + sumVal - sumInv) }
    }
    // ¿Falta un tramo? (14/11/2026: NVDA cerró en 8 + 0,6 acc. y la captura solo enseñaba el de 0,6 → sellada a
    // −1,7 % en vez de −25 %). Si el lote se cierra entero con el G/P del broker, ese G/P sobre el invertido tiene
    // que parecerse al % de los precios de la fila (× apalancamiento). Margen ancho: divisa y comisiones.
    let faltaTramo = null
    if (!sigueAbierta && todosGp && Number(pos.invested) > 0) {
      const pa = Number(base.c.precio_apertura), pc = Number(base.c.precio_cierre)
      if (pa > 0 && pc > 0) {
        const lev = Number(base.c.apalancamiento) || Number(pos.apalancamiento) || 1
        const pctPrecio = (pc / pa - 1) * 100 * lev, pctGp = sumGp / Number(pos.invested) * 100
        if (Math.abs(pctGp - pctPrecio) > Math.max(6, Math.abs(pctPrecio) * 0.4)) faltaTramo = { pctGp, pctPrecio }
      }
    }
    salida.push({ ...base, pos, invertido: invertido == null ? null : r2(invertido), valorCierre: valorCierre == null ? null : r2(valorCierre),
      faltaTramo, gp: todosGp ? r2(sumGp) : base.gp, tramos: rs.length, porGp, repartido: base.repartido || 0,
      motivoBroker: rs.map(r => r.c.motivo_broker).find(Boolean) || null })
  }
  // Filas sin lote del mismo broker y ticker: broker mal leído o nombre no reconocido (casan por invertido).
  for (const r of sueltas) {
    let pos = null, brokerCorregido = false, porImporte = false
    if (r.invertido != null) {
      pos = positions.find(p => p.broker !== r.broker && !usados.has(p.id) && r.mismoTicker(p.ticker) &&
        Math.abs(Number(p.invested) - r.invertido) <= Math.max(0.5, Math.abs(r.invertido) * 0.005)) || null
      brokerCorregido = !!pos
      if (!pos) {
        pos = positions.find(p => p.broker === r.broker && !usados.has(p.id) && !vistos.has(p.id) &&
          Math.abs(Number(p.invested) - r.invertido) <= Math.max(0.5, Math.abs(r.invertido) * 0.005)) || null
        porImporte = !!pos
      }
    }
    if (pos) usados.add(pos.id)
    salida.push({ ...r, pos, brokerCorregido, porImporte, tramos: 1, porGp: false, motivoBroker: r.c.motivo_broker || null })
  }
  for (const r of crudas.filter(r => r.ya)) salida.push({ ...r, pos: null, tramos: 1, porGp: false, motivoBroker: r.c.motivo_broker || null })

  for (const r of salida) {
    const { c, pos, fecha, fApert, invertido, valorCierre } = r
    const brokerF = pos ? pos.broker : r.broker
    const lev = Number(c.apalancamiento) || Number(pos?.apalancamiento) || 1
    // % de precio: de los precios de la fila si vienen (sin divisa ni apalancamiento); si no, del importe ÷ apalancamiento.
    const pa = Number(c.precio_apertura), pc = Number(c.precio_cierre)
    const pct = pa > 0 && pc > 0 ? (pc / pa - 1) * 100 : pctLev(invertido, valorCierre, lev)
    // El distintivo SL/TP del broker manda sobre la deducción por precio.
    const mb = String(r.motivoBroker || '').toUpperCase()
    const motivoB = mb === 'TP' ? 'xTP' : mb === 'SL' ? 'xSL' : null
    const reciente = !fecha || fecha >= desdeCierres
    // Dudosa: importes que no cuadran, o una fecha de cierre anterior a la apertura de la posición que cierra.
    const dudosa = (!r.porGp && r.tramos === 1 && !r.repartido && r.gp != null && invertido != null && valorCierre != null && Math.abs(invertido + r.gp - valorCierre) > 0.05) ||
      (!!pos && !!fecha && !!pos.entry_date && fecha < pos.entry_date)
    // Fecha de cierre imposible (24/10/2026: RR.L sellada con la de apertura, 24/08): sin fecha, anterior a la
    // apertura, igual a la apertura leída, o una posición que seguía abierta en el último cierre y "cerró" antes.
    // Bloquea el aplicar hasta que José la corrija o la confirme en el selector de fecha.
    const fechaDudosa = !fecha || (!!fApert && fecha === fApert) ||
      (!!pos && !!pos.entry_date && fecha <= pos.entry_date && pos.entry_date < diasAntes(hoy, 2)) ||
      (!!pos && !!desde && fecha < diasAntes(desde, 1))
    filas.push({
      sel: !r.ya && (reciente || !!pos), ya: r.ya, reciente, dudosa: dudosa && !r.corregidoPct, porImporte: !!r.porImporte, brokerCorregido: !!r.brokerCorregido, motivoB, corregidoPct: r.corregidoPct,
      fechaDudosa, fechaEditada: false, faltaTramo: r.faltaTramo || null, tramoOk: false, corrige: r.corrige, tramos: r.tramos, porGp: r.porGp, repartido: r.repartido || 0,
      ticker: pos ? pos.ticker : r.t, broker: brokerF, textos: r.textos, fApert: fApert || null,
      // Sin importes legibles: se escriben a mano en la fila (antes no había dónde y el cierre se quedaba atascado).
      manual: invertido == null || valorCierre == null,
      invertido: invertido ?? (pos ? Number(pos.invested) : null), valorCierre, fecha_cierre: fecha,
      entry_date: pos?.entry_date || fApert || null,
      apalancamiento: lev,
      pct: invertido > 0 && valorCierre != null ? (valorCierre / invertido - 1) * 100 : null,
      motivo: motivoB || motivoPropuesto(pos, pct) || 'manual',
      mapear: pos ? String(pos.id) : '',
    })
  }
  // Primero lo que hay que decidir; lo ya registrado o antiguo, al final.
  const abajo = f => (f.ya && !f.corrige) || (!f.ya && !f.reciente && !f.mapear)
  return filas.sort((a, b) => abajo(a) - abajo(b) || String(b.fecha_cierre).localeCompare(String(a.fecha_cierre)))
}

// ¿Está ya en el histórico un cierre de ese broker con esa fecha? Por lote (misma apertura) o por valor.
// Sirve para volver a comprobarlo cuando José corrige a mano la fecha de un cierre en la revisión.
export function yaSellado(c, fecha, hist, simbolos = []) {
  if (!fecha) return false
  const eq = new Set([String(c.ticker || '').toUpperCase(), ...(c.textos || []).flatMap(variantes), ...simbolosDe(c.textos || [], simbolos)])
  return (hist || []).some(h => h.broker === c.broker && h.closed_date === fecha &&
    ((c.fApert && h.entry_date === c.fApert) || (eq.has(String(h.ticker || '').toUpperCase()) &&
      (c.invertido == null || c.manual || Math.abs(Number(h.invested) - c.invertido) <= Math.max(1, Math.abs(c.invertido) * 0.005)))))
}
