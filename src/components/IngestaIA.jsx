import { useState, useEffect } from 'react'
import { extraerAuto } from '../lib/ia'
import { MOTIVOS_CIERRE, fetchCierresDesde, fechaLocalISO, corregirFechaCierre } from '../lib/posiciones-db'
import { aprenderAlias } from '../lib/quotes'
import { construirDiff, diasAntes, yaSellado } from '../lib/ingesta-diff'
import { BLOQUES } from '../lib/bloques'
import './ingesta.css'

const fmt$ = v => v == null ? '—' : Number(v).toLocaleString('es-ES', { minimumFractionDigits: 2, maximumFractionDigits: 2 })



const BROKERS_UI = [{ id: 'etoro', label: 'eToro' }, { id: 'xtb', label: 'XTB' }, { id: 'ibkr', label: 'IBKR' }]
const HOY = () => new Date().toISOString().slice(0, 10)

// Ingesta única (24/10/2026): José va echando capturas de cualquier broker y de
// cualquier pantalla (posiciones abiertas o historial de cerradas), en varias tandas;
// cada una se lee por separado y la IA dice qué es. Al revisar se cruza todo: valores,
// altas, cierres REALES del historial (fecha e importe del broker, motivo por SL/TP)
// y lo que falta sin dato de cierre. NUNCA auto-commit: José revisa y acepta.
let SEQ = 0
const PARALELO = 3

export default function IngestaIA({ positions, simbolos = [], onAplicar, desde = null, liquidez = {} }) {
  const [estado, setEstado] = useState('cola')  // cola | leyendo | diff
  const [cola, setCola] = useState([])          // [{id, file, url, est: pend|leyendo|ok|error, err, res, broker, tipo}]
  const [diff, setDiff] = useState(null)
  const [hist, setHist] = useState([])
  const [aviso, setAviso] = useState(null)
  const [arrastre, setArrastre] = useState(false)
  // Una captura soltada fuera de la tarjeta haría que el navegador abriera la imagen y se perdiera la cola.
  useEffect(() => {
    const parar = e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault() }
    window.addEventListener('dragover', parar); window.addEventListener('drop', parar)
    return () => { window.removeEventListener('dragover', parar); window.removeEventListener('drop', parar) }
  }, [])

  const conocidas = () => positions.map(p => ({ broker: p.broker, ticker: p.ticker, invertido: Number(p.invested) }))
  // Ventana de cierres "de esta semana": desde 7 días antes del último cierre sellado (o 21 días).
  const desdeCierres = desde ? diasAntes(desde, 7) : diasAntes(fechaLocalISO(), 21)

  function anadir(files) {
    const nuevos = [...(files || [])].filter(f => f.type?.startsWith('image/'))
      .map(f => ({ id: ++SEQ, file: f, url: URL.createObjectURL(f), est: 'pend', err: null, res: null, broker: '', tipo: '' }))
    if (nuevos.length) { setCola(c => [...c, ...nuevos]); setAviso(null) }
  }
  const quitar = id => setCola(c => { const x = c.find(y => y.id === id); if (x) URL.revokeObjectURL(x.url); return c.filter(y => y.id !== id) })
  const setItem = (id, patch) => setCola(c => c.map(x => x.id === id ? { ...x, ...patch } : x))
  // Lo que se usa al cruzar: lo corregido por José manda sobre lo detectado.
  const brokerDe = x => x.broker || x.res?.extracciones?.[0]?.broker || ''
  const tipoDe = x => x.tipo || x.res?.tipo || ''

  async function leerYRevisar() {
    setEstado('leyendo'); setAviso(null)
    const conoc = conocidas()
    let actual = cola
    const pend = actual.filter(x => x.est === 'pend' || x.est === 'error')
    let i = 0
    async function trabajador() {
      while (i < pend.length) {
        const it = pend[i++]
        setItem(it.id, { est: 'leyendo', err: null })
        try {
          const res = await extraerAuto(it.file, conoc)
          actual = actual.map(x => x.id === it.id ? { ...x, est: 'ok', res } : x)
          setItem(it.id, { est: 'ok', res })
        } catch (e) {
          actual = actual.map(x => x.id === it.id ? { ...x, est: 'error', err: String(e.message || e) } : x)
          setItem(it.id, { est: 'error', err: String(e.message || e) })
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(PARALELO, pend.length) }, trabajador))
    const fallos = actual.filter(x => x.est === 'error')
    if (fallos.length) { setEstado('cola'); setAviso(`${fallos.length} captura(s) no se pudieron leer: reintenta o quítalas.`); return }
    await revisar(actual)
  }

  async function revisar(items = cola) {
    let h = hist
    try { h = await fetchCierresDesde(diasAntes(desdeCierres, 120)); setHist(h) } catch { /* sin histórico: no se deduplica */ }
    // Divisas de las filas (IBKR da BAMNB en EUR, 25/10/2026: se sumaba como si fueran dólares).
    const monedas = new Set(items.filter(x => x.est === 'ok').flatMap(x => (x.res.extracciones || [])
      .flatMap(e => e.posiciones || []).map(r => String(r.moneda || 'USD'))).filter(m => m && m.toUpperCase() !== 'USD'))
    const fx = { USD: 1 }
    if (monedas.size) {
      const base = [...new Set([...monedas].map(m => m === 'GBp' || m === 'GBX' ? 'GBP' : m.toUpperCase()))]
      try {
        const r = await fetch('/api/quotes?symbols=' + base.map(m => encodeURIComponent(m + 'USD=X')).join(',')).then(x => x.json())
        for (const q of r.quotes || []) if (q.price > 0) fx[q.symbol.replace('USD=X', '')] = q.price
        if (fx.GBP) { fx.GBp = fx.GBP / 100; fx.GBX = fx.GBP / 100 }
      } catch { /* sin cambio: esas filas se marcan para revisar */ }
    }
    setDiff(construirDiff(items, positions, h, fx, { simbolos, desde, desdeCierres }))
    setEstado('diff')
  }


  // ─── Coherencia (25/10/2026): nada se aplica con datos sin cuadrar; BTP PIDE lo que falta ───
  // Número escrito a mano: admite 2.537,43 · 2537,43 · 2,537.43 · 2537.43 (el último separador es el decimal).
  const numE = v => {
    let t = String(v ?? '').replace(/[\s$€]/g, '')
    if (!t) return null
    const iC = t.lastIndexOf(','), iP = t.lastIndexOf('.')
    if (iC > iP) t = t.replace(/\./g, '').replace(',', '.')
    else if (iP > iC && iC > -1) t = t.replace(/,/g, '')
    const x = Number(t)
    return Number.isFinite(x) ? x : null
  }
  const cubiertaEn = (d, f) => d.nuevas.some(n => n.sel && n.mapear === String(f.pos.id)) ||
    d.cierres.some(c => c.sel && !c.ya && c.mapear === String(f.pos.id))
  const liqDe = (d, b) => d.liq[b] ?? numE(d.liqManual?.[b]) ?? null
  function cuadreDe(d) {
    const brokers = [...new Set([...Object.keys(d.totales || {}), ...(d.sinLiq || [])])]
    return brokers.map(b => {
      const upd = d.updates.filter(u => u.sel && u.pos.broker === b).reduce((a, u) => a + Number(u.valor ?? u.pos.current_value ?? 0), 0)
      const alt = d.nuevas.filter(n => n.sel && n.broker === b).reduce((a, n) => a + Number(n.valor ?? n.invertido ?? 0), 0)
      const quedan = d.faltantes.filter(f => f.pos.broker === b && f.decision !== 'cerrada' && !cubiertaEn(d, f))
        .reduce((a, f) => a + Number(f.pos.current_value ?? f.pos.invested), 0)
      const l = liqDe(d, b) ?? liquidez?.[b] ?? 0
      const p = upd + alt + quedan + Number(l), t = d.totales?.[b]
      const dif = t != null ? p - t : null
      return { b, p, t, dif, ok: dif == null || Math.abs(dif) <= Math.max(5, t * 0.005), sinLiq: d.liq[b] == null }
    })
  }
  function faltaInfo(d) {
    const f = []
    for (const u of d.updates) if (u.sel && u.dudosa && !u.revisado) f.push(u.invLeido != null
      ? `${u.pos.ticker}: el bróker da ${fmt$(u.invLeido)} $ invertidos y BTP tiene ${fmt$(u.pos.invested)} $ — si compraste más, sube la captura de la compra; si no, pulsa "dar por bueno" en su fila`
      : `${u.pos.ticker}: los importes no cuadran — míralos en la captura y pulsa "dar por bueno" en su fila`)
    for (const n of d.nuevas) if (n.sel && !n.mapear && !n.entry_date) f.push(`${(n.ticker || n.nombre || '?').toUpperCase()}: fecha de apertura`)
    for (const c of d.cierres) if (c.sel && !c.ya) {
      if (c.fechaDudosa && !c.fechaEditada) f.push(`${c.ticker}: fecha de cierre dudosa — corrígela o confírmala`)
      if (c.invertido == null || c.valorCierre == null) f.push(`${c.ticker}: importe del cierre — escríbelo en su fila ("recibido $") o desmarca el cierre si no es de esta semana`)
      if (c.faltaTramo && !c.tramoOk) f.push(`${c.ticker}: el G/P leído (${c.faltaTramo.pctGp.toFixed(1)} %) no cuadra con los precios (${c.faltaTramo.pctPrecio.toFixed(1)} %) — ¿falta un tramo en la captura? Sube el historial completo o confírmalo`)
    }
    for (const x of d.faltantes) if (!cubiertaEn(d, x)) {
      if (!x.decision) f.push(`${x.pos.ticker} (${x.pos.broker}): no sale ni abierta ni en el historial — ¿sigue abierta o se cerró?`)
      else if (x.decision === 'cerrada' && (!x.fecha || numE(x.importe) == null)) f.push(`${x.pos.ticker}: fecha e importe de cierre`)
    }
    for (const q of cuadreDe(d)) {
      if (q.sinLiq && numE(d.liqManual?.[q.b]) == null) f.push(`${q.b}: saldo disponible (la captura no lo enseña)`)
      else if (!q.ok && !d.aceptaDif?.[q.b]) f.push(`${q.b}: no cuadra con el total de la captura (${q.dif > 0 ? '+' : ''}${fmt$(q.dif)} $) — revisa o marca "acepto la diferencia" arriba, en la línea de ${q.b}`)
    }
    return f
  }

  // Antes de mandar al borrador: resolver los mapeos manuales (una "alta" que en
  // realidad era una posición existente con otro nombre) y exigir fecha de apertura.
  async function aplicar() {
    const d0 = diff
    const falta = faltaInfo(d0)
    if (falta.length) { setAviso(`Falta información (${falta.length}): ${falta.join(' · ')}`); return }
    // Saldo escrito a mano donde la captura no lo enseñaba.
    const d = { ...d0, liq: { ...d0.liq, ...Object.fromEntries(Object.entries(d0.liqManual || {}).filter(([b]) => d0.liq[b] == null).map(([b, v]) => [b, numE(v)]).filter(([, v]) => v != null)) } }
    const updates = [...d.updates]
    const cerrados = new Set()
    let aprendidos = 0
    for (const n of d.nuevas) {
      if (!n.sel || !n.mapear) continue
      const pos = positions.find(p => String(p.id) === String(n.mapear))
      if (!pos) continue
      updates.push({
        pos, invertido: n.invertido, valor: n.valor, sel: true,
        curado: false, dudosa: false, textos: n.textos, canon: true,
      })
      cerrados.add(pos.id)
      // Aprender el nombre del broker para que la próxima captura lo reconozca sola.
      // Nunca de un mapeo propuesto solo por importe: el nombre leído puede ser un error de lectura.
      if (n.mapear !== n.mapearAuto) aprendidos += await aprenderAlias(pos.ticker, n.textos) || 0
    }
    // También se aprenden los nombres de lo que se resolvió solo (p.ej. "Micron" → MU).
    // Nunca de las coincidencias laxas: un alias mal aprendido se arrastra para siempre.
    for (const u of updates) {
      if (u.sel && u.canon && !cerrados.has(u.pos.id)) aprendidos += await aprenderAlias(u.pos.ticker, u.textos) || 0
    }
    // Fechas mal selladas en el histórico: se corrigen ya (no dependen del borrador ni del cierre de semana).
    for (const c of d.cierres) if (c.corrige?.sel && c.corrige.a) {
      try { await corregirFechaCierre(c.corrige.id, c.corrige.a) } catch (e) { setAviso(`No se pudo corregir la fecha de ${c.ticker}: ${e.message || e}`); return }
    }
    // Cierres del historial aceptados: con su posición abierta (si la hay) y los datos reales.
    const cierres = d.cierres.filter(c => c.sel && !c.ya).map(c => {
      const pos = c.mapear ? positions.find(p => String(p.id) === String(c.mapear)) || null : null
      return {
        pos, motivo: c.motivo,
        real: {
          ticker: pos ? pos.ticker : c.ticker, broker: c.broker,
          entry_date: c.entry_date || pos?.entry_date || null,
          closed_date: c.fecha_cierre || fechaLocalISO(),
          invested: c.invertido ?? pos?.invested, closed_value: c.valorCierre,
          apalancamiento: c.apalancamiento || 1,
        },
      }
    })
    const sinDatos = cierres.filter(c => c.real.invested == null || c.real.closed_value == null)
    if (sinDatos.length) {
      setAviso(`Cierre sin importes legibles: ${sinDatos.map(c => c.real.ticker).join(', ')}. Desmárcalo o vuelve a pasar la captura.`)
      return
    }
    // Faltantes que José da por cerradas: cierre con SUS datos (fecha, importe, motivo), nunca con el último valor.
    const cubiertas = new Set(cierres.filter(c => c.pos).map(c => c.pos.id))
    for (const f of d.faltantes) {
      if (f.decision !== 'cerrada' || cerrados.has(f.pos.id) || cubiertas.has(f.pos.id)) continue
      cierres.push({ pos: f.pos, motivo: f.motivo, real: {
        ticker: f.pos.ticker, broker: f.pos.broker, entry_date: f.pos.entry_date || null,
        closed_date: f.fecha, invested: Number(f.pos.invested), closed_value: numE(f.importe),
        apalancamiento: f.pos.apalancamiento || 1,
      } })
      cubiertas.add(f.pos.id)
    }
    // Las que siguen abiertas no se tocan (no van como faltantes: nada se cierra con el último valor).
    const faltantes = []
    onAplicar({ ...d, updates, nuevas: d.nuevas.filter(n => !n.mapear), faltantes, cierres, aprendidos })
    cola.forEach(x => URL.revokeObjectURL(x.url))
    setCola([]); setDiff(null); setEstado('cola'); setAviso(null)
  }

  // Toda la tarjeta acepta capturas (25/10/2026): con la cola llena, lo natural es soltar la siguiente sobre
  // la lista, no sobre el recuadro de arriba. En la revisión, soltar añade a la cola y vuelve a ella.
  const zona = {
    onDragOver: e => { if ([...(e.dataTransfer?.types || [])].includes('Files')) { e.preventDefault(); if (!arrastre) setArrastre(true) } },
    onDragLeave: e => { if (!e.currentTarget.contains(e.relatedTarget)) setArrastre(false) },
    onDrop: e => {
      e.preventDefault(); setArrastre(false)
      if (estado === 'leyendo') return
      anadir(e.dataTransfer.files)
      if (estado === 'diff') { setEstado('cola'); setAviso(null) }
    },
  }

  if (estado === 'cola' || estado === 'leyendo') {
    const leyendo = estado === 'leyendo'
    const nPend = cola.filter(x => x.est !== 'ok').length
    return (
      <div className={'ingesta card' + (arrastre ? ' arrastrando' : '')} {...zona}>
        <label className="dropzone">
          <input type="file" accept="image/*" multiple hidden disabled={leyendo}
                 onChange={e => { anadir(e.target.files); e.target.value = '' }} />
          <b>{cola.length ? 'Añade más capturas' : 'Arrastra aquí las capturas de tus brokers'}</b>
          <span>(o toca para elegirlas; puedes soltarlas en cualquier parte de este recuadro) · eToro / XTB / IBKR · posiciones abiertas e historial de cerradas, en las tandas que quieras</span>
        </label>
        {cola.length > 0 && <div className="cola-capturas">
          {cola.map(x => (
            <div key={x.id} className={'cap-item est-' + x.est}>
              <img src={x.url} alt="" />
              <div className="cap-info">
                <span className="cap-est">{{ pend: 'pendiente', leyendo: 'leyendo…', ok: '✓ leída', error: '✗ error' }[x.est]}</span>
                {x.est === 'ok' && <>
                  <select className="diff-sel" value={tipoDe(x)} title="Qué pantalla es (corrígelo si la IA se equivoca)"
                    onChange={e => setItem(x.id, { tipo: e.target.value })}>
                    <option value="abiertas">abiertas</option>
                    <option value="cerradas">historial</option>
                    <option value="mixta">abiertas + historial</option>
                  </select>
                  <select className="diff-sel" value={brokerDe(x)} title="Broker (corrígelo si la IA se equivoca)"
                    onChange={e => setItem(x.id, { broker: e.target.value })}>
                    {BROKERS_UI.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
                  </select>
                  <span className="cap-n">{(x.res.extracciones || []).reduce((a, e) => a + (e.posiciones || []).length + (e.cierres || []).length, 0)} filas</span>
                </>}
                {x.err && <span className="auth-err" title={x.err}>{x.err.slice(0, 60)}</span>}
              </div>
              {!leyendo && <button className="btn-escape" title="Quitar" onClick={() => quitar(x.id)}>✕</button>}
            </div>
          ))}
        </div>}
        {aviso && <p className="auth-err">{aviso}</p>}
        {cola.length > 0 && <div className="modal-botones">
          {nPend > 0
            ? <button className="btn-primario" disabled={leyendo} onClick={leerYRevisar}>
                {leyendo ? 'Leyendo capturas…' : `Leer ${nPend === cola.length ? 'todas' : 'las pendientes'} (${nPend}) y revisar`}</button>
            : <button className="btn-primario" onClick={() => revisar()}>Revisar</button>}
          {!leyendo && <button className="btn-escape" onClick={() => { cola.forEach(x => URL.revokeObjectURL(x.url)); setCola([]); setAviso(null) }}>vaciar</button>}
        </div>}
      </div>
    )
  }

  // ── Pantalla de revisión ──
  const d = diff
  const toggle = (arr, i) => setDiff({ ...d, [arr]: d[arr].map((x, j) => j === i ? { ...x, sel: !x.sel } : x) })
  // Intercambio manual: la última palabra sobre qué es invertido y qué es valor la tienes tú
  const permutar = (arr, i) => setDiff({ ...d, [arr]: d[arr].map((x, j) =>
    j === i ? { ...x, invertido: x.valor, valor: x.invertido, permutado: !x.permutado, dudosa: false } : x) })
  const setCampo = (arr, i, campo, val) =>
    setDiff({ ...d, [arr]: d[arr].map((x, j) => j === i ? { ...x, [campo]: val } : x) })
  // Candidatas a mapeo: posiciones del mismo broker que no aparecen ya como actualizadas
  const yaVistas = new Set(d.updates.map(u => u.pos.id))
  const candidatas = broker => positions.filter(p => p.broker === broker && !yaVistas.has(p.id))
  // Una faltante deja de serlo si un alta se mapea a ella o un cierre del historial la cierra.
  const cubierta = f => cubiertaEn(d, f)
  const falta = faltaInfo(d)

  return (
    <div className={'ingesta card num' + (arrastre ? ' arrastrando' : '')} {...zona}>
      <div className="diff-head">
        <b>Revisión de capturas</b>
        <button className="btn-sec" title="Volver a las capturas para añadir más o corregir broker/tipo; lo leído no se vuelve a leer"
          onClick={() => { setEstado('cola'); setAviso(null) }}>← capturas ({cola.length})</button>
      </div>

      {(() => {
        // Cuadre por bróker (25/10/2026): lo que BTP tendrá al aceptar frente al total que la propia captura enseña.
        const filas = cuadreDe(d)
        if (!filas.length) return null
        const setMapa = (k, b, v) => setDiff({ ...d, [k]: { ...(d[k] || {}), [b]: v } })
        return <div className="diff-cuadre">
          <h4>Cuadre con el total de la captura</h4>
          {filas.map(({ b, p, t, dif, ok, sinLiq }) => (
            <div key={b} className="diff-row">
              <span className="t">{b}</span>
              <span>BTP {fmt$(p)}</span>
              {t != null ? <span>captura <b>{fmt$(t)}</b></span> : <span className="warn">la captura no enseña el total</span>}
              {dif != null && (ok ? <span className="ok-cap">✓ cuadra</span>
                : <span className="down" title="Revisa saldo, cierres y valores antes de aplicar">✗ {dif > 0 ? '+' : ''}{fmt$(dif)} $</span>)}
              {sinLiq && <label className={'diff-pick' + (numE(d.liqManual?.[b]) == null ? ' falta' : '')} title="La captura no enseña el saldo disponible: escríbelo (el de la pantalla del bróker)">
                saldo disponible <input className="diff-sel" inputMode="decimal" placeholder={fmt$(liquidez?.[b])} value={d.liqManual?.[b] ?? ''}
                  onChange={e => setMapa('liqManual', b, e.target.value)} /></label>}
              {!ok && <label className="diff-pick warn" title="Solo si has revisado y la diferencia es real (p. ej. céntimos de cambio o un dato que el bróker no enseña)">
                <input type="checkbox" checked={!!d.aceptaDif?.[b]} onChange={() => setMapa('aceptaDif', b, !d.aceptaDif?.[b])} /> acepto la diferencia</label>}
            </div>
          ))}
        </div>
      })()}

      {d.updates.length > 0 && <>
        <h4>Actualizaciones ({d.updates.length})</h4>
        {d.updates.map((u, i) => (
          <label key={i} className="diff-row">
            <input type="checkbox" checked={u.sel} onChange={() => toggle('updates', i)} />
            <span className="t">{u.pos.ticker} <i>{u.pos.broker}</i></span>
            <span>valor {fmt$(u.pos.current_value)} → <b>{fmt$(u.valor)}</b></span>
            {u.invertido != null && Math.abs(u.invertido - u.pos.invested) > 0.01 &&
              <span className="warn">invertido {fmt$(u.pos.invested)} → <b>{fmt$(u.invertido)}</b></span>}
            <a className="btn-permutar" title="Intercambiar invertido y valor en esta fila"
               onClick={e => { e.preventDefault(); permutar('updates', i) }}>⇄</a>
            {u.divisa && <span className="warn" title={`La captura da esta fila en ${u.divisa.moneda}: ${fmt$(u.divisa.valor)} ${u.divisa.moneda}`}>{u.divisa.fx ? `${u.divisa.moneda}→$ ×${u.divisa.fx.toFixed(4)}` : `${u.divisa.moneda} sin cambio`}</span>}
            {u.curado && <span className="warn" title="El valor leído no cuadraba con invertido + G/P y G/P %: se ha tomado la pareja que cuadra">corregido por %</span>}
            {u.repartido && <span className="warn" title="La captura traía todos los lotes de este valor juntos: el valor se ha repartido entre ellos por número de acciones">lote · reparto de {u.repartido}</span>}
            {u.lote && <span className="ok-cap" title="Has comprado más de este valor: lo que ya tenías conserva su invertido y la compra nueva va como lote aparte, en Altas">+ lote nuevo en altas</span>}
            {u.invLeido != null && <span className="warn" title="Invertido que enseña el bróker. No se aplica: no hay captura de la compra que lo explique">bróker: invertido {fmt$(u.invLeido)}</span>}
            {u.dudosa && <button type="button" className={'btn-revisar' + (u.revisado ? ' ok' : '')} title="Los importes de esta fila no cuadran con lo que hay en BTP y no se puede decidir solo: compruébalos en la captura y pulsa para darlos por buenos"
              onClick={e => { e.preventDefault(); setCampo('updates', i, 'revisado', !u.revisado) }}>{u.revisado ? '✓ dado por bueno' : '⚠ no cuadra · dar por bueno'}</button>}
          </label>
        ))}
      </>}

      {d.nuevas.length > 0 && <>
        <h4>Altas propuestas ({d.nuevas.length})</h4>
        {d.nuevas.map((n, i) => (
          <div key={i} className="diff-row diff-alta">
            <label className="diff-pick">
              <input type="checkbox" checked={n.sel} onChange={() => toggle('nuevas', i)} />
              <span className="t">{(n.ticker || n.nombre || '?').toUpperCase()} <i>{n.broker}</i></span>
            </label>
            <span>invertido {fmt$(n.invertido)} · valor {fmt$(n.valor)}</span>
            {n.loteDe && <span className="ok-cap" title={'Compra añadida a un valor que ya tienes: va como lote aparte, con su fecha y su invertido (total del bróker menos lo que ya había). Valor repartido ' + (n.porAcciones ? 'por acciones' : 'por coste')}>lote nuevo</span>}
            {n.repetida && <span className="warn" title="Este valor ya está en BTP y esta fila no explica ninguna compra nueva (captura repetida o lista de operaciones): no se suma. Márcala solo si de verdad es otra posición">fila repetida · no se suma</span>}
            {!n.loteDe && <a className="btn-permutar" title="Intercambiar invertido y valor en esta fila"
               onClick={e => { e.preventDefault(); permutar('nuevas', i) }}>⇄</a>}
            {/* Solo en caso de duda: si de ese broker no falta ninguna posición por
                aparecer, el alta no puede ser otra cosa y el selector sobra. */}
            {!n.loteDe && candidatas(n.broker).length > 0 && (
              <label className="diff-pick" title="Si en realidad ya la tienes en BTP con otro nombre, dilo aquí: se actualiza en vez de duplicarse y BTP aprende cómo la llama este broker.">
                ¿ya la tienes?
                <select className="diff-sel" value={n.mapear}
                  onChange={e => setCampo('nuevas', i, 'mapear', e.target.value)}>
                  <option value="">no, es nueva</option>
                  {candidatas(n.broker).map(p => <option key={p.id} value={p.id}>sí → {p.ticker}</option>)}
                </select>
                {n.mapear && n.mapear === n.mapearAuto && <span className="warn" title="Nombre no reconocido, pero el invertido coincide al céntimo con esta posición: casi seguro es una lectura errónea del ticker."> mismo invertido</span>}
              </label>
            )}
            {!n.mapear && <>
              <label className={'diff-pick' + (n.sel && !n.entry_date ? ' falta' : '')}
                title="Fecha de apertura de la posición. Si la captura no la trae, hay que ponerla a mano.">
                abierta
                <input type="date" className="diff-sel" max={HOY()} value={n.entry_date}
                  onChange={e => setCampo('nuevas', i, 'entry_date', e.target.value)} />
              </label>
              {n.deCaptura && <span className="ok-cap" title="Fecha leída de la captura">✓cap.</span>}
              <select className="diff-sel" value={n.bloque} title="Tesis (estrategia) de la nueva posición"
                onChange={e => setCampo('nuevas', i, 'bloque', e.target.value)}>
                {BLOQUES.map(b => <option key={b.id} value={b.id}>{b.label}</option>)}
              </select>
            </>}
          </div>
        ))}
      </>}

      {d.cierres.length > 0 && (() => {
        // Lo que cierra una posición abierta de BTP siempre va arriba, sea cual sea la fecha leída.
        const arriba = c => !!c.corrige || (!c.ya && (c.reciente || !!c.mapear))
        const vivos = d.cierres.map((c, i) => [c, i]).filter(([c]) => arriba(c))
        const resto = d.cierres.map((c, i) => [c, i]).filter(([c]) => !arriba(c))
        const fila = ([c, i]) => (
          <div key={i} className={'diff-row' + (c.ya ? ' apagada' : '')}>
            <label className="diff-pick">
              <input type="checkbox" checked={c.sel} disabled={c.ya} onChange={() => toggle('cierres', i)} />
              <span className="t">{c.ticker} <i>{c.broker}</i></span>
            </label>
            {c.ya ? <span>{c.fecha_cierre ? c.fecha_cierre.slice(2).split('-').reverse().join('/') : '—'}</span>
              : <label className={'diff-pick' + (c.sel && c.fechaDudosa && !c.fechaEditada ? ' falta' : '')}
                  title={c.fechaDudosa ? 'Fecha de cierre dudosa (sin fecha, igual a la de apertura o anterior al último cierre): corrígela o confírmala' : 'Fecha de cierre leída de la captura'}>
                  <input type="date" className="diff-sel" max={HOY()} value={c.fecha_cierre || ''}
                    onChange={e => { const f = e.target.value, ya = yaSellado(c, f, hist, simbolos)
                      setDiff({ ...d, cierres: d.cierres.map((x, j) => j === i ? { ...x, fecha_cierre: f, fechaEditada: true, ...(ya ? { ya: true, sel: false } : {}) } : x) }) }} />
                  {c.fechaDudosa && !c.fechaEditada && <a className="down" title="Si la fecha es correcta, confírmala aquí"
                    onClick={e => { e.preventDefault(); setDiff({ ...d, cierres: d.cierres.map((x, j) => j === i ? { ...x, fechaEditada: true } : x) }) }}> ⚠ fecha · confirmar</a>}
                </label>}
            {c.manual && !c.ya
              ? <label className={'diff-pick' + (c.sel && c.valorCierre == null ? ' falta' : '')} title="El historial del bróker no trae el importe: escribe lo que recibiste al cerrar (invertido + beneficio), en dólares">
                  {fmt$(c.invertido)} → recibido $
                  <input className="diff-sel" inputMode="decimal" value={c.valTxt ?? ''} placeholder="importe"
                    onChange={e => setDiff({ ...d, cierres: d.cierres.map((x, j) => j === i ? { ...x, valTxt: e.target.value, valorCierre: numE(e.target.value) } : x) })} /></label>
              : <span>{fmt$(c.invertido)} → <b>{fmt$(c.valorCierre)}</b></span>}
            {(() => { const pc = c.invertido > 0 && c.valorCierre != null ? (c.valorCierre / c.invertido - 1) * 100 : null
              return pc != null && <b className={pc >= 0 ? 'up' : 'down'}>{pc >= 0 ? '+' : ''}{pc.toFixed(1)} %</b> })()}
            {c.ya ? (c.corrige
              ? <label className="diff-pick warn" title="Este cierre ya está en el histórico, pero con otra fecha: márcalo para corregirla">
                  <input type="checkbox" checked={c.corrige.sel} onChange={() => setDiff({ ...d, cierres: d.cierres.map((x, j) => j === i ? { ...x, corrige: { ...x.corrige, sel: !x.corrige.sel } } : x) })} />
                  ya en el histórico con fecha {c.corrige.de.split('-').reverse().join('/')} → corregir a {c.corrige.a.split('-').reverse().join('/')}
                </label>
              : <span className="warn">ya en el histórico</span>) : <>
              <select className="diff-sel" value={c.motivo} title="Motivo del cierre: propuesto comparando la salida con el SL/TP de la posición"
                onChange={e => setCampo('cierres', i, 'motivo', e.target.value)}>
                {MOTIVOS_CIERRE.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
              <label className="diff-pick" title="Posición abierta de BTP que cierra. 'Solo histórico' = no estaba en BTP (abierta y cerrada entre cierres).">
                cierra
                <select className="diff-sel" value={c.mapear} onChange={e => setCampo('cierres', i, 'mapear', e.target.value)}>
                  <option value="">solo histórico</option>
                  {positions.filter(p => p.broker === c.broker).map(p => <option key={p.id} value={p.id}>{p.ticker} · {fmt$(p.invested)}</option>)}
                </select>
              </label>
              {c.porImporte && c.mapear && <span className="warn" title="El nombre no se reconoce, pero el invertido coincide con esta posición">mismo invertido</span>}
              {c.brokerCorregido && <span className="warn" title="La captura se leyó como de otro broker; se ha casado con la posición de este por ticker e invertido">broker corregido</span>}
              {c.tramos > 1 && <span className="ok-cap" title="El broker lo cerró en varias líneas (tramos del mismo lote): se suman en un solo cierre">{c.tramos} tramos</span>}
              {c.repartido > 1 && <span className="warn" title="Una sola línea del historial para varios lotes: se reparte por acciones">reparto de {c.repartido}</span>}
              {c.porGp && <span className="ok-cap" title="Importe = invertido de BTP + beneficio neto del broker (el historial no trae valor de apertura)">invertido + G/P</span>}
              {c.corregidoPct && <span className="warn" title="El importe leído no cuadraba con el % de la fila: se ha recalculado con el %">importe por %</span>}
              {c.motivoB && <span className="ok-cap" title="Motivo marcado por el propio broker en la captura">✓{c.motivoB === 'xTP' ? 'TP' : 'SL'} broker</span>}
              {c.mapear && (() => { const p = positions.find(x => String(x.id) === c.mapear); return p && c.invertido != null && c.invertido < Number(p.invested) * 0.995
                ? <span className="warn" title="Se cierra menos de lo invertido: la posición se reduce, no se borra">parcial</span> : null })()}
              {!c.reciente && <span className="warn" title="Fecha de cierre anterior al último cierre de semana: compruébala">fecha antigua</span>}
              {c.dudosa && <span className="down" title="Invertido + G/P no cuadra con el valor de cierre: compruébalo en la captura">⚠ revisar</span>}
              {c.faltaTramo && <a className={c.tramoOk ? 'ok-cap' : 'down'} title="El beneficio leído del broker no cuadra con los precios de apertura y cierre: puede faltar un tramo de este cierre en la captura (fila cortada). Sube el historial completo; si el importe es correcto, pulsa para confirmarlo"
                onClick={e => { e.preventDefault(); setDiff({ ...d, cierres: d.cierres.map((x, j) => j === i ? { ...x, tramoOk: !x.tramoOk } : x) }) }}>{c.tramoOk ? '✓ tramo confirmado' : '⚠ ¿falta un tramo? · confirmar'}</a>}
            </>}
          </div>
        )
        return <>
          <h4>Cierres del historial ({vivos.length})</h4>
          {vivos.map(fila)}
          {!vivos.length && <p className="diff-nota">Ningún cierre nuevo en el historial{resto.length ? ' (revisa los plegados: si alguno es de esta semana, márcalo y elige qué posición cierra)' : ''}.</p>}
          {resto.length > 0 && <details className="diff-mas">
            <summary>{resto.length} ya registrados o anteriores a {desdeCierres.slice(2).split('-').reverse().join('/')}</summary>
            {resto.map(fila)}
          </details>}
        </>
      })()}

      {d.faltantes.some(f => !cubierta(f)) && <>
        <h4>No aparecen ni abiertas ni en el historial — dime qué pasó ({d.faltantes.filter(f => !cubierta(f)).length})</h4>
        {d.faltantes.map((f, i) => cubierta(f) ? null : (
          <div key={i} className="diff-row">
            <span className="t">{f.pos.ticker} <i>{f.pos.broker}</i></span>
            <span>último valor {fmt$(f.pos.current_value)}</span>
            <select className={'diff-sel' + (!f.decision ? ' falta' : '')} value={f.decision} title="Lo mejor es pasar la captura que falta (abiertas o historial); si no, dilo aquí"
              onChange={e => setCampo('faltantes', i, 'decision', e.target.value)}>
              <option value="">— ¿qué pasó? —</option>
              <option value="abierta">sigue abierta (no salía en la captura)</option>
              <option value="cerrada">se cerró</option>
            </select>
            {f.decision === 'cerrada' && <>
              <label className={'diff-pick' + (!f.fecha ? ' falta' : '')}>fecha
                <input type="date" className="diff-sel" max={HOY()} value={f.fecha} onChange={e => setCampo('faltantes', i, 'fecha', e.target.value)} /></label>
              <label className={'diff-pick' + (numE(f.importe) == null ? ' falta' : '')} title="Importe recibido al cerrar (invertido + G/P), en dólares">importe $
                <input className="diff-sel" inputMode="decimal" value={f.importe} onChange={e => setCampo('faltantes', i, 'importe', e.target.value)} /></label>
              <select className="diff-sel" value={f.motivo} title="Motivo del cierre (viaja al histórico)"
                onChange={e => setCampo('faltantes', i, 'motivo', e.target.value)}>
                {MOTIVOS_CIERRE.map(m => <option key={m} value={m}>{m}</option>)}
              </select>
            </>}
          </div>
        ))}
      </>}

      {Object.keys(d.liq).length > 0 &&
        <p className="diff-liq">Liquidez detectada: {Object.entries(d.liq).map(([b, v]) => `${b} $${fmt$(v)}`).join(' · ')}</p>}

      {falta.length > 0 && <div className="diff-falta">
        <h4>Falta información para aplicar ({falta.length})</h4>
        <ul>{falta.map((x, i) => <li key={i}>{x}</li>)}</ul>
      </div>}

      {aviso && <p className="auth-err">{aviso}</p>}

      <p className="diff-nota">Nada se escribe en la base de datos hasta que pulses CERRAR SEMANA:
        actualizaciones, altas y cierres quedan en el borrador y se pueden deshacer.
        Lo único que se guarda al aplicar son los nombres aprendidos de cada broker.</p>

      <div className="modal-botones">
        <button className="btn-primario" onClick={aplicar} disabled={falta.length > 0}
          title={falta.length ? 'Completa lo que falta (lista de arriba)' : ''}>
          {falta.length ? `Faltan ${falta.length} dato(s)` : 'Aplicar al borrador'}
        </button>
      </div>
    </div>
  )
}
