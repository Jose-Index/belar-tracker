# BTP · API Belar (lectura/escritura por token) — 19/09/2026

Puerta de acceso de Belar (Claude) a la BD de BTP sin pasar por el RLS de sesión.
Motivo: el RLS por email de la Fase 2 impide leer con la clave publicable; Belar necesita
leer posiciones al inicio de cada sesión y escribir cierres, alertas y calendario (§6, §12).

## Infraestructura (fuente de verdad — actualizar aquí ante cualquier cambio)
| Qué | Valor |
|---|---|
| Producción BTP | https://btp-belar.vercel.app (rama `btp`) |
| Supabase BTP | aoexwfqlmfopemysyvtc (org Index Lab) |
| Tracker antiguo | belar-tracker.vercel.app · Supabase ruqgzfoperkfmahpbpcv · CONGELADO 02/08/2026 · apagado previsto ≤ 26/09/2026 |
| Repo | Jose-Index/belar-tracker, rama `btp` |

## Variables de entorno (Vercel → Settings → Environment Variables, Production)
- `SUPABASE_SECRET_KEY` — clave secreta (service role) del dashboard de Supabase. Solo servidor. Marcar *Sensitive*.
- `BELAR_TOKEN` — cadena aleatoria larga (≥32 caracteres). José la guarda en su gestor de contraseñas y la pega en la conversación con Belar SOLO en el momento de configurar la variable de red de Claude; nunca en el chat en claro si puede evitarse.
- `SUPABASE_URL` — opcional; si no existe se usa `VITE_SUPABASE_URL`.
- `CRON_SECRET` — opcional (30/09/2026): si existe, el cron de Vercel lo envía como Bearer y `/api/universo-refresh` lo acepta.
- La clave publicable (`VITE_SUPABASE_PUBLISHABLE_KEY`) la usan también las rutas api/ para verificar el JWT de sesión del usuario.

Tras crearlas: **Redeploy** del último despliegue (las funciones leen las variables al arrancar).

## Rutas
### GET /api/belar-lectura
Cabecera `Authorization: Bearer <BELAR_TOKEN>` (o `x-belar-token`).
- `?que=todo` (defecto): posiciones abiertas, alertas, calendario ≥ hoy, app_state (liquidez), últimos 4 snapshots.
- `?que=posiciones|alertas|calendario|liquidez|historico` (historico = `position_history`; columnas reales: `broker`, `event_date`, `week_end`)
- `?que=esquema` → tabla → columnas reales (OpenAPI de PostgREST).
- `?que=tabla&tabla=positions&limite=200&orden=updated_at.desc` → cualquier tabla de la lista blanca.
Respuesta siempre con `served_at` y `Cache-Control: no-store`.

### POST /api/belar-escritura
Body JSON: `{ "tabla", "accion", "datos", "filtro"?, "nota"? }`
- Tablas y acciones: positions (insert/update/upsert), alerts (idem), calendar_events (idem), position_notes (insert), repositorio (insert/update/upsert), verdict_history (insert), app_state (update/upsert por `key`; p. ej. `{"tabla":"app_state","accion":"upsert","datos":{"key":"btc_wallet","value":{"qty":0.01470635}}}`).
- `update` exige `filtro` (p.ej. `{ "id": 21 }`) y un único objeto en `datos`.
- Sin `delete`. En BTP `positions` contiene solo las abiertas (no existe `is_open`); los cierres viven en `position_history` y los sella la ingesta de capturas de la app en el cierre de semana. Belar no sella cierres por esta ruta.
- Antes de escribir se comprueban las columnas contra el esquema real: columnas inexistentes → 400 con la lista de las existentes.
- Cada escritura se registra en los logs de Vercel (`[belar-escritura] …`).

### Buscador de la Tesis (30/09/2026) — ver docs/claude_btp-cartera-v3-300926.md
- `GET /api/universo?mercado=US,EU&cap=MG,M,P&pe_min=10&pe_max=35&pe_na=1&sector=…&rating_max=2.5&rating_na=1&earn_dias=15&ma50=1&ma200=1&p3m=1&q=texto&orden=cap_usd.desc&limite=300`
  → `{ n, filas }`. Abierta (datos públicos de mercado). `?estado=1` → estado del último refresco y tamaño del universo.
- `POST /api/universo-refresh?paso=auto|forzar|estado&presupuesto=42` → refresco reanudable del universo desde el
  screener de Yahoo (progreso en `app_state.universo_refresh`; `pendiente:true` mientras quede tarea).
  Auth: `Bearer BELAR_TOKEN` | `Bearer CRON_SECRET` | JWT de sesión Supabase. Belar por curl:
  `while :; do curl -s -X POST -H "Authorization: Bearer $BELAR_TOKEN" "https://btp-belar.vercel.app/api/universo-refresh?paso=auto" | grep -q '"pendiente":true' || break; done`
- `POST /api/universo-refresh?paso=prueba` → diagnóstico de las puertas de Yahoo desde Vercel sin tocar la base de datos
  (cookie+crumb, screener, spark con y sin sesión, chart con UA mínimo y con UA de Chrome). Comprobado el 30/09/2026:
  todas funcionan con el `User-Agent` mínimo de api/quotes; con el UA completo de Chrome Yahoo devuelve 429 en todas
  (regla: en api/*.js el UA de Yahoo es siempre el mínimo, `H` de api/_yahoo.js).
- `POST /api/universo-series` `{ "symbols": [...] }` (≤100) → tendencia por valor (perf 3d/1M/3M/6M, MA20, ATR≈,
  ATRs sobre MA20) calculada con spark de Yahoo y guardada en `universo`. Misma auth que el refresco.
- `GET /api/history?symbol=X&range=3y&ohlc=1` → serie diaria de 3 años con máximos y mínimos (Ficha).
- Rangos de `/api/history`: 1d, 5d, 1mo, 3mo (02/11/2026, portada 3M), 6mo, ytd, 1y (semanal), 1yd, 2y, 3y, 5y (semanal), max (mensual).
- `universo` está en la lista blanca de `?que=tabla`.

### Vigía BTP (01/10/2026) — `api/vigia.js`
Vigila los niveles que el bróker no admite como orden: posiciones con `sl_type = 'ALERTA'` (se marca en el panel de
detalle, casilla 🔔). Compara `sl_price` (suelo/SL) y `tp_price` (TP) con Yahoo (chart v8; usa el mínimo/máximo del día
para no perder toques entre pasadas) y, solo con el mercado del símbolo abierto (cripto siempre):
- cruce del nivel → alerta en el Radar (`autor: vigia`, severidad alta) + push ntfy (prioridad máxima);
- precio a ≤2 % del nivel → alerta y push de aviso (una vez).
Cada aviso se da una sola vez por posición, tipo y nivel (`app_state.vigia.disparos`); si el nivel cambia, se rearma.
- **BTP v4 (15/11/2026):** vigila todas las posiciones con stop u objetivo, no solo las marcadas 🔔 (en esas el cierre es manual;
  en el resto el aviso es informativo). Distancia de aviso por volatilidad: un ATR (aviso 1) y medio ATR (aviso 2), con el ATR de
  `app_state.belar_diario.niveles`; sin ATR, 2 %. Una vez al día comprueba la BTC Combo MA200 sobre la última vela cerrada
  (BTC-USD de Yahoo) y avisa cuando la señal cambia; su estado queda en `app_state.vigia.combo`.
- `GET /api/vigia` pasada normal · `?dry=1` simula sin escribir ni notificar · `?test=1` manda un push de prueba.
- `POST /api/vigia?aviso=1` `{ titulo, mensaje, prioridad?: 3|4|5, tags?: [] }` → manda ese aviso al móvil por el canal del Vigía (15/11/2026).
  Lo usa la pasada diaria de Belar programado: desde la nube de Claude ntfy rechaza la publicación directa (cuota por IP compartida).
- Auth: `Bearer CRON_SECRET` | `Bearer BELAR_TOKEN` | sesión Supabase.
- Lanzador: cron-job.org cada 5 minutos con cabecera `Authorization: Bearer <CRON_SECRET>` (el plan Hobby de Vercel solo permite un cron diario).
- Push: variable `NTFY_TOPIC` en Vercel → Preview (canal privado de ntfy; app ntfy en el iPhone suscrita a ese canal). Sin ella, solo Radar.
- Estado: `app_state.vigia = { last_run, last_ok, vigiladas, errores, disparos }`; la leyenda de Posiciones lo muestra y marca ¡PARADO! si en horario de mercado lleva >20 min sin pasada.
- Robustez (14/10/2026): el mínimo/máximo del día sale de las velas de 5 min de la sesión regular de hoy (se descartan velas a más de un 8 % del precio), no de `regularMarketDayLow` (el 06/10 dio 0 en la apertura de Londres y disparó un SL falso en ZEG.L). Los errores pasajeros de Supabase se reintentan una vez a los 2 s y la ruta ya no devuelve 500: si falla, responde 200 con `ok:false` y lo deja en `app_state.vigia_error`.
- Unidades: el nivel se compara tal cual con el precio de Yahoo del símbolo canónico (Londres cotiza en peniques, GBp).
- No sustituye a una orden real: hasta 5 min de retraso y cierre manual. Solo para lo que el bróker no admite.

## Uso desde Belar
```bash
curl -s -H "Authorization: Bearer $BELAR_TOKEN" "https://btp-belar.vercel.app/api/belar-lectura?que=posiciones"
curl -s -X POST -H "Authorization: Bearer $BELAR_TOKEN" -H "Content-Type: application/json" \
  https://btp-belar.vercel.app/api/belar-escritura \
  -d '{"tabla":"alerts","accion":"insert","datos":{...},"nota":"Radar 19/09"}'
```
Protocolo: al inicio de sesión Belar lee `?que=todo`. Positions solo se escribe en cierre de semana
(sobrescritura desde capturas) o para sellar cierres; alerts y calendar_events son de escritura libre de Belar.

### Belar diario (15/11/2026) — tarea programada de Claude, no es código de este repositorio
De lunes a viernes a las 22:35 (Madrid) una sesión de Claude revisa todas las posiciones abiertas (niveles en ATR, tendencia,
noticias y expertos, BTC Combo, oro, fechas de resultados) y deja lo material en `alerts` (título "DIARIO dd/mm · …"),
`calendar_events` (`source: belar`) y el parte del día en `app_state.belar_diario`. Sus dos programas viven en
`app_state.belar_diario_codigo` (`datos`, `publicar`); la tarea comprueba su SHA-256 antes de ejecutarlos.
Los commits de Belar se hacen desde el 15/11/2026 por `git push` con la conexión de GitHub de Claude (autor: el correo de José);
el editor web con Chrome queda como plan B.

## Segunda puerta: función Edge `belar` en Supabase (07/12/2026)
Vercel devuelve a ratos su página de comprobación antibot (HTTP 403, "Vercel Security Checkpoint") a las peticiones de Belar,
que no salen de un navegador (05/12 y 07/12/2026). El Vigía y la app no se ven afectados. Para no depender de Chrome,
Belar tiene una segunda puerta que no pasa por Vercel:

- Base: `https://aoexwfqlmfopemysyvtc.supabase.co/functions/v1/belar/`
- Rutas (mismos parámetros y mismas respuestas que las de Vercel, con `"via":"supabase-edge"`):
  `estado` · `lectura?que=…` · `escritura` (POST) · `quotes?symbols=…` · `history?symbol=…&range=…&ohlc=1` ·
  `aviso` (POST, igual que `/api/vigia?aviso=1`) · `cierre` (POST, solo aquí; ver abajo).
- Autorización: el mismo `Authorization: Bearer $BELAR_TOKEN` en TODAS las rutas, también en `quotes` e `history`.
- Permisos de `escritura`: idénticos a `api/belar-escritura` (misma lista de tablas y acciones; sin delete ni `position_history`).
- La función no guarda el token: solo su huella SHA-256 (constante `HUELLA`). A la base llega con la clave de servicio que
  Supabase inyecta en la función (`SUPABASE_SERVICE_ROLE_KEY`); no hay secretos creados a mano. El canal de ntfy del aviso va
  escrito en la función desplegada (o en `NTFY_TOPIC` si se define como secreto de la función).
- `verify_jwt` desactivado (la función hace su propia autorización).
- Código: `supabase/functions/belar/index.ts` (en el repo, con la huella y el canal sustituidos por marcadores; el repo es público).
  Se despliega con el conector de Supabase de Claude (proyecto BTP), no con Vercel.
- Orden de uso: Vercel primero; si responde 403 con la página de comprobación, la función Edge.
- Rotación del token: además de la variable de Vercel, recalcular la huella (`printf '%s' "$TOKEN" | sha256sum`) y volver a desplegar la función.

### POST …/belar/cierre — sellar el cierre de UNA posición (07/12/2026, autorizado por José)
Sustituye al cierre desde Chrome con la sesión de José. Replica `registrarCierre` de la app.
Body: `{ position_id, ticker, closed_date: "AAAA-MM-DD", closed_value, close_reason, notes?, pl_pct?, nota_repositorio?, sumar_caja?, caja_importe?, simular? }`.
- Comprueba que `ticker` coincide con el de la fila `position_id` (409 si no).
- Orden: alta en `position_history` → baja de esa única fila de `positions` (por id y ticker) → alta en `repositorio` como CERRADA →
  si `sumar_caja`, suma `caja_importe` (o `closed_value`) a `app_state.liquidez` del bróker.
- Si la baja falla, el alta en `position_history` se deshace. `pl_pct` se calcula como `closed_value / invested − 1` si no se pasa.
- `simular: true` devuelve el plan sin escribir nada. Es el único borrado que admite la función.

### Tareas programadas con doble puerta (07/12/2026)
- Belar diario: programas v4 en `app_state.belar_diario_codigo` (`datos` y `publicar` prueban Vercel y, si no devuelve JSON, la función Edge;
  la última línea de `datos` dice qué puerta se usó). El arranque de la tarea descarga los programas con la misma doble puerta.
  Huellas v4: `datos` adcbfbe2…7142e1b0, `publicar` 8f451bb5…fa17070a4.
- Belar gurús: los bloques de lectura, guardado y aviso de su texto prueban Vercel y después la función Edge.

```bash
curl -s -H "Authorization: Bearer $BELAR_TOKEN" "https://aoexwfqlmfopemysyvtc.supabase.co/functions/v1/belar/lectura?que=todo"
```

## Seguridad
- Token en tiempo constante; sin token válido → 401 sin detalle.
- La clave secreta no sale del servidor. La publicable sigue en el frontend con RLS intacto.
- Lista blanca de tablas; nada de SQL libre; DDL sigue siendo solo por el editor SQL (regla de oro nº4).
- `POST /api/ia-capturas` (lectura de capturas con la clave de Anthropic del servidor) exige desde el 15/11/2026 la sesión de la app
  (JWT de Supabase) o el token de Belar; sin credenciales responde 401. Antes estaba abierta. El cliente la envía desde `src/lib/ia.js`.
- Rutas que siguen abiertas porque solo sirven datos de mercado: `quotes`, `history`, `universo` y `activos`.


## Latido de las tareas programadas (15/11/2026)

El Vigía avisa (Radar + push, una vez por hueco, a partir de las 10:00 de Madrid) si `app_state.belar_diario.at` es anterior al último día hábil o si `app_state.gurus_feed.actualizado` no es de hoy. Estado en `app_state.vigia.latido`.


## Aportaciones por la API (15/11/2026)

`POST /api/belar-escritura` admite `contributions` con `insert` (fecha, broker, importe_eur, importe_usd, notes). Fuente: la hoja INVERSIÓN de José.

## Niveles de aviso manuales (15/11/2026)

`positions.niveles` (jsonb, nulo si no hay): `[{precio, sentido: "sube"|"baja", nota, simbolo?}]`. `simbolo` es un símbolo de Yahoo cuando el nivel es de otro activo (p. ej. `GC=F` para la posición de oro). El Vigía avisa al acercarse (un ATR, o 2 % sin ATR) y al tocar; una vez por nivel. Son avisos, no órdenes, y no cuentan en el Platt. Se editan en el panel de la posición ("Niveles de aviso") o por la API de escritura.
