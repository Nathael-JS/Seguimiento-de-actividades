import Fastify from 'fastify'
import fastifyStatic from '@fastify/static'
import { existsSync, readFileSync } from 'node:fs'
import { createHmac, randomBytes, randomInt, randomUUID, scrypt, scryptSync, timingSafeEqual } from 'node:crypto'
import { promisify } from 'node:util'
import { respaldo } from './db.js'

// Datos con que arranca una base vacía: server/datos/inicio (inicio limpio) o, en las pruebas automáticas,
// server/datos/pruebas (DATOS_SEMILLA=pruebas): los de los mockups, con cuentas de prueba
const leer = (archivo) => JSON.parse(readFileSync(new URL(`./datos/${process.env.DATOS_SEMILLA ?? 'inicio'}/${archivo}`, import.meta.url)))
const dist = new URL('../dist/', import.meta.url)

// Menor número = más rango. Encargados: Gerente, Senior, Ing. Full. Técnico e Ing. Jr son del mismo nivel
const RANGO = { gte: 0, sr: 1, full: 2, jr: 3, tec: 3 }
const esEncargado = (u) => RANGO[u.role] <= 2
// Quién puede tener a quién a su cargo (por puesto): el Full, a técnicos e Ing. Jr; el Senior, además a Full; el
// gerente, a todos, también a otros gerentes. Entre técnico e Ing. Jr no hay encargado, solo ayudante
const lidera = (jefe, sub) => RANGO[jefe] <= 2 && (RANGO[jefe] < RANGO[sub] || (jefe === 'gte' && sub === 'gte'))
// Super administrador: role 'sa', o 'sr' con sa = true si un gerente lo integró a la plantilla de su departamento
const esSA = (u) => !!u && (u.role === 'sa' || u.sa === true)
const ESTADOS = ['done', 'progress', 'pending', 'incomplete']
const NIVELES_CRIT = ['simple', 'normal', 'alta', 'critica']

const noEmpleado = { type: 'string', pattern: '^\\d{1,10}$' }
const texto = (max) => ({ type: 'string', maxLength: max })
const porEmpleado = { params: { type: 'object', properties: { no: noEmpleado } } }
// Criticidad de una actividad diaria; la crítica va debajo de la urgente pero sí se hereda (ver /heredar).
// 'nueva': recién creada en el Tablero, por clasificar (cuenta como normal al ordenar)
const criticidad = { enum: ['nueva', 'simple', 'normal', 'alta', 'critica'] }
// Tarea recurrente: al llegar su siguiente periodo se crea una copia nueva (ver renovarRecurrentes)
const PERIODOS = ['diaria', 'semanal', 'mensual']
const recurrencia = { enum: PERIODOS }
const PESO_CRITICIDAD = { simple: 0, nueva: 1, normal: 1, alta: 2, critica: 3 }
// desde: inicio del día local de quien consulta (instante UTC). Con él solo se ven las abiertas y las realizadas hoy
// hoy: fecha local de quien consulta (AAAA-MM-DD); con ella se generan los avisos de atraso
// zona: zona horaria IANA del navegador (America/Mexico_City); con hoy, calcula el rate de aprobación
const consulta = {
  type: 'object',
  properties: {
    desde: { type: 'string', format: 'date-time' },
    hoy: { type: 'string', format: 'date' },
    zona: { type: 'string', maxLength: 64, pattern: '^[A-Za-z_+\\-/0-9]+$' },
  },
}
const conDesde = { ...porEmpleado, querystring: consulta }
const conRate = { querystring: consulta }
const notificacionSchema = { params: { type: 'object', properties: { no: noEmpleado, id: { type: 'integer', minimum: 1 } } } }
const token = { type: 'string', minLength: 1, maxLength: 64 }
// Mínimo 10 caracteres, mayúscula, minúscula, número y símbolo (las mismas reglas que muestra el frontend)
const passwordNueva = {
  type: 'string', minLength: 10, maxLength: 100,
  pattern: '^(?=.*[a-z])(?=.*[A-Z])(?=.*\\d)(?=.*[^A-Za-z0-9])',
}
const claveDepto = { type: 'string', pattern: '^[a-z0-9-]{1,20}$' }
const objeto = (requeridos, properties) => ({ type: 'object', required: requeridos, additionalProperties: false, properties })

const crearDeptoSchema = { body: objeto(['por', 'nombre'], { por: noEmpleado, nombre: { type: 'string', minLength: 3, maxLength: 60, pattern: '\\S' } }) }
// Una fila por empleado; las reglas que dependen de otros (encargado, correo repetido) las revisa el servidor
// email vacío: personal temporal, solo con su número; se registra cuando le ponen su correo
const filaPlantilla = objeto(['no', 'name', 'role', 'shift', 'boss'], {
  no: { type: 'string', pattern: '^\\d{4,10}$' },
  name: { type: 'string', minLength: 3, maxLength: 100, pattern: '\\S' },
  email: { anyOf: [{ type: 'string', format: 'email', maxLength: 100 }, { const: '' }] },
  role: { enum: ['tec', 'jr', 'full', 'sr'] },
  shift: { enum: ['A', 'B', 'C', 'D'] },
  area: { type: 'string', maxLength: 100 },
  boss: { type: 'string', pattern: '^\\d{1,10}$' },
})
const plantillaSchema = {
  params: { type: 'object', properties: { clave: claveDepto } },
  body: objeto(['por', 'filas'], {
    por: noEmpleado,
    filas: { type: 'array', minItems: 1, maxItems: 500, items: filaPlantilla },
    soloRevisar: { type: 'boolean' },
  }),
}
// Super administrador. :empleado (no :no) porque :no se reserva para "mi propia cuenta"
const porEmpleadoAdmin = { params: { type: 'object', properties: { empleado: noEmpleado } } }
const confirmarSchema = { body: objeto(['por', 'password'], { por: noEmpleado, password: { type: 'string', minLength: 1, maxLength: 100 } }) }
const editarUsuarioSchema = {
  ...porEmpleadoAdmin,
  body: objeto(['por'], {
    por: noEmpleado, name: { type: 'string', minLength: 3, maxLength: 100, pattern: '\\S' }, shift: { enum: ['A', 'B', 'C', 'D'] }, role: { enum: ['tec', 'jr', 'full', 'sr', 'gte'] }, activo: { type: 'boolean' },
  }),
}
const accionAdminSchema = { ...porEmpleadoAdmin, body: objeto(['por'], { por: noEmpleado }) }
const fecha = { type: 'string', format: 'date' }
const registrosSchema = { querystring: objeto([], { q: { type: 'string', maxLength: 100 }, evento: { type: 'string', maxLength: 40 }, desde: fecha, hasta: fecha }) }
const purgarSchema = { body: objeto(['por', 'antes'], { por: noEmpleado, antes: fecha }) }
const verificarSchema = { body: objeto(['token', 'codigo'], { token, codigo: { type: 'string', pattern: '^\\d{6}$' } }) }
// Registro: solo quien viene en la plantilla de su departamento (cargada por su gerente), con su número y correo
const registroSchema = {
  body: objeto(['no', 'email', 'password'], { no: noEmpleado, email: { type: 'string', maxLength: 100 }, password: passwordNueva }),
}
// Super administrador corrige una fila de plantilla por registrar
const plantillaFilaSchema = {
  params: { type: 'object', properties: { empleado: noEmpleado } },
  body: objeto(['por'], { por: noEmpleado, no: noEmpleado, email: { type: 'string', format: 'email', maxLength: 100 } }),
}
const recuperarSchema = { body: objeto(['no', 'email'], { no: noEmpleado, email: { type: 'string', maxLength: 100 }, codigo: { type: 'string', pattern: '^\\d{6}$' } }) }
const cambiarSchema = { body: objeto(['token', 'password'], { token, password: passwordNueva }) }
const cambiarPropiaSchema = { ...porEmpleado, body: objeto(['actual', 'nueva'], { actual: texto(100), nueva: passwordNueva }) }

const loginSchema = {
  body: {
    type: 'object',
    required: ['usuario', 'password'],
    additionalProperties: false,
    properties: {
      usuario: { type: 'string', minLength: 1, maxLength: 100, pattern: '\\S' },
      password: { type: 'string', minLength: 1, maxLength: 100 },
      // Acceso por el que entra: Gerencia (Gerente, Senior, Ing. Full) o Jr / Técnico
      tipo: { enum: ['gerencia', 'operativo', 'admin'] },
    },
  },
}

const registrarSchema = {
  body: {
    type: 'object',
    required: ['por', 'para', 'fecha', 'turno', 'puntos'],
    additionalProperties: false,
    properties: {
      por: noEmpleado,
      para: noEmpleado,
      fecha: { type: 'string', format: 'date' },
      turno: { enum: ['A', 'B', 'C', 'D'] },
      puntos: {
        type: 'array',
        minItems: 1,
        maxItems: 20,
        items: {
          type: 'object',
          // Sin porcentaje: el avance lo da el estado (nace pendiente; Realizada = hecha)
          required: ['texto'],
          additionalProperties: false,
          properties: {
            texto: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
          },
        },
      },
      comentario: texto(500),
      // Diaria (estándar) o urgente; la urgente trae el fin del turno elegido, en la hora del navegador
      prioridad: { enum: ['diaria', 'urgente'] },
      criticidad,
      cierre: { type: 'string', format: 'date-time' },
      recurrencia,
    },
  },
}

const actualizarSchema = {
  params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
  body: {
    type: 'object',
    required: ['por', 'estado'],
    additionalProperties: false,
    properties: {
      por: noEmpleado,
      estado: { enum: ESTADOS },
      nota: texto(500),
    },
  },
}

// Tarea que registra el propio técnico / Ing. Jr. cierre: fin de su turno (instante UTC calculado en su navegador)
const propiaSchema = {
  body: objeto(['por', 'textos', 'prioridad', 'hoy'], {
    por: noEmpleado,
    // Una o varias (Tablero: una por renglón); el encargado recibe un solo aviso
    textos: { type: 'array', minItems: 1, maxItems: 20, items: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' } },
    prioridad: { enum: ['diaria', 'urgente'] },
    criticidad,
    hoy: { type: 'string', format: 'date' },
    cierre: { type: 'string', format: 'date-time' },
    recurrencia,
  }),
}

// Editar una actividad ya creada. recurrencia 'no' la deja de repetir
const editarSchema = {
  params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
  body: objeto(['por'], {
    por: noEmpleado,
    texto: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
    comentario: { type: 'string', maxLength: 500 },
    fecha: { type: 'string', format: 'date' },
    turno: { enum: ['A', 'B', 'C', 'D'] },
    recurrencia: { enum: ['no', ...PERIODOS] },
  }),
}

// Tarea guardada (plantilla personal para reutilizar), con su criticidad
const guardadaSchema = {
  body: objeto(['por', 'texto', 'criticidad'], {
    por: noEmpleado,
    texto: { type: 'string', minLength: 1, maxLength: 200, pattern: '\\S' },
    criticidad: { enum: ['simple', 'normal', 'alta', 'critica'] },
    comentario: { type: 'string', maxLength: 500 },
    recurrencia,
  }),
}

const comentario = { type: 'string', minLength: 1, maxLength: 300, pattern: '\\S' }
const responderSchema = {
  params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
  body: objeto(['por', 'accion', 'hoy'], {
    por: noEmpleado, accion: { enum: ['aceptar', 'rechazar', 'redirigir'] }, comentario, para: noEmpleado,
    hoy: { type: 'string', format: 'date' },
  }),
}
const heredarSchema = {
  params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } },
  body: {
    type: 'object',
    required: ['por', 'para', 'hoy', 'motivo'],
    additionalProperties: false,
    // hoy: la fecha local de quien hereda; la del servidor es UTC y de noche ya es mañana en México
    properties: { por: noEmpleado, para: noEmpleado, hoy: { type: 'string', format: 'date' }, motivo: comentario },
  },
}

const fechaSchema = { type: 'string', format: 'date' }
const matrizSchema = {
  ...porEmpleado,
  querystring: objeto(['desde', 'hasta', 'hoy'], { desde: fechaSchema, hasta: fechaSchema, hoy: fechaSchema }),
}
const reporteSchema = {
  body: {
    type: 'object',
    required: ['por', 'empleados', 'desde', 'hasta'],
    additionalProperties: false,
    properties: {
      por: noEmpleado,
      empleados: { type: 'array', minItems: 1, maxItems: 500, uniqueItems: true, items: noEmpleado },
      desde: { type: 'string', format: 'date' },
      hasta: { type: 'string', format: 'date' },
      turno: { enum: ['A', 'B', 'C', 'D'] },
    },
  },
}

// Instante exacto en UTC; cada navegador lo muestra en su hora local
const ahora = () => new Date().toISOString()
const DIA = 86_400_000
const VIGENCIA_PASSWORD = 90 // días
// Fecha del navegador aceptable: a un día o menos de la del servidor (cubre cualquier zona horaria)
const hoyValido = (hoy) => Math.abs(Date.parse(hoy) - Date.parse(new Date().toISOString().slice(0, 10))) <= DIA
const diasPassword = (u) => VIGENCIA_PASSWORD - Math.floor((Date.now() - Date.parse(u.pwdChanged)) / DIA)

// MFA con app autenticadora (TOTP, RFC 6238): HMAC-SHA1 del paso de 30 s, 6 dígitos. La clave va en base32,
// que es como la leen Google / Microsoft Authenticator
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'
const aBase32 = (buf) => [...buf].map((b) => b.toString(2).padStart(8, '0')).join('').match(/.{5}/g)
  .map((bits) => BASE32[parseInt(bits, 2)]).join('') // 20 bytes = 160 bits = 32 caracteres exactos
const deBase32 = (s) => Buffer.from([...s].map((c) => BASE32.indexOf(c).toString(2).padStart(5, '0')).join('')
  .match(/.{8}/g).map((bits) => parseInt(bits, 2)))
const pasoActual = () => Math.floor(Date.now() / 30_000)
export function totp(secreto, paso = pasoActual()) {
  const contador = Buffer.alloc(8)
  contador.writeBigUInt64BE(BigInt(paso))
  const h = createHmac('sha1', deBase32(secreto)).update(contador).digest()
  return String((h.readUInt32BE(h[19] & 0xf) & 0x7fffffff) % 1_000_000).padStart(6, '0')
}
// Paso del código si es válido: se tolera ±30 s de desfase del reloj del teléfono y un código ya usado no se
// acepta otra vez (alguien que lo vea en pantalla no puede reutilizarlo)
const pasoDelCodigo = (secreto, codigo, ultimo = -1) =>
  [pasoActual() - 1, pasoActual(), pasoActual() + 1].find((p) => p > ultimo && totp(secreto, p) === codigo)
const APP_MFA = 'Seguimiento de Actividades'

// Contraseñas con scrypt ("scrypt$sal$hash" en base64): nunca se guardan ni se pueden ver tal cual
const scryptAsync = promisify(scrypt)
const formato = (sal, hash) => `scrypt$${sal.toString('base64')}$${hash.toString('base64')}`
export const hashSync = (password) => { const sal = randomBytes(16); return formato(sal, scryptSync(password, sal, 64)) }
const coincideSync = (guardada, intento) => {
  const [tipo, sal, hash] = String(guardada).split('$')
  return tipo === 'scrypt' && timingSafeEqual(scryptSync(intento, Buffer.from(sal, 'base64'), 64), Buffer.from(hash, 'base64'))
}
const hashPassword = async (password) => { const sal = randomBytes(16); return formato(sal, await scryptAsync(password, sal, 64)) }
// Con un usuario que no existe se compara contra un hash cualquiera: tarda lo mismo y no delata qué usuarios hay
const HASH_FALSO = hashSync(randomUUID())
async function passwordCorrecta(guardada, intento) {
  const [tipo, sal, hash] = (guardada ?? HASH_FALSO).split('$')
  if (tipo !== 'scrypt') return false
  const esperado = Buffer.from(hash, 'base64')
  const real = await scryptAsync(intento, Buffer.from(sal, 'base64'), esperado.length)
  return timingSafeEqual(real, esperado) && !!guardada
}
// Temporal que da el super administrador: cumple las reglas (mayúscula, minúscula, número, símbolo, 10+)
const passwordTemporal = () => `Tmp-${aBase32(randomBytes(5))}!${randomInt(10, 100)}`
// Turnos (en pantalla Turno 1 a 4): A matutino 07:00–15:00, B vespertino 15:00–22:30, C nocturno 22:30–07:00 y D
// administrativo 08:00–17:30. Tras el C viene el A del día siguiente; el administrativo sigue con el administrativo
const SIGUIENTE_TURNO = { A: 'B', B: 'C', C: 'A', D: 'D' }
// Fin de cada turno en minutos desde la medianoche del día en que empieza (el C termina al día siguiente)
const FIN_TURNO = { A: 15 * 60, B: 22 * 60 + 30, C: 31 * 60, D: 17 * 60 + 30 }
const minutos = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3))
const UMBRAL_EXTRA = 15
// Tiempo extra: solo el que el empleado registró antes de salir, y solo si se quedó más de 15 min después del fin
// del turno; cuenta lo que se quedó de verdad, hasta lo registrado. La salida antes de la entrada es del día siguiente
const tiempoExtra = ({ entrada, salida, extraPlan }, turno) => {
  if (!salida || !extraPlan) return 0
  const real = minutos(salida) + (salida < entrada ? 1440 : 0) - FIN_TURNO[turno]
  return real > UMBRAL_EXTRA ? Math.min(real, extraPlan) : 0
}
const diaHabil = (fecha) => new Date(fecha).getUTCDay() % 6 !== 0 // lunes a viernes
// Fechas AAAA-MM-DD se leen como medianoche UTC, así que sumar 24 h nunca salta ni repite un día
const sumarDias = (fecha, n) => new Date(Date.parse(fecha) + n * 86_400_000).toISOString().slice(0, 10)
const diaSiguiente = (fecha) => sumarDias(fecha, 1)
// Siguiente fecha de una recurrente: diaria = siguiente día hábil; semanal = +7 días; mensual = el mismo día
// del mes siguiente (diaMes; si ese mes no lo tiene, su último día: 31 → 30 de abril → 31 de mayo)
export function siguienteFecha(fecha, periodo, diaMes) {
  if (periodo === 'semanal') return sumarDias(fecha, 7)
  if (periodo === 'mensual') {
    const [a, m] = fecha.split('-').map(Number) // m es el mes actual en 1..12 = el siguiente en 0..11
    const ultimo = new Date(Date.UTC(a, m + 1, 0)).getUTCDate()
    return new Date(Date.UTC(a, m, Math.min(diaMes ?? Number(fecha.slice(8)), ultimo))).toISOString().slice(0, 10)
  }
  let f = diaSiguiente(fecha)
  while (!diaHabil(f)) f = diaSiguiente(f)
  return f
}
const conRecurrencia = (periodo, fecha) => (periodo ? { recurrencia: periodo, ...(periodo === 'mensual' && { diaMes: Number(fecha.slice(8)) }) } : {})
const zonaValida = (zona) => {
  try { return !!new Intl.DateTimeFormat('en', { timeZone: zona }) } catch { return false }
}

// superadmins: [{ name, email, password, no? }] (de la variable de entorno SUPERADMINS; ver server/index.js)
// estado: los datos cargados de PostgreSQL (server/db.js); sin él, los de prueba (JSON) en memoria.
// guardar(estado): se llama después de cada petición a la API, antes de responder, para escribir lo que cambió
// salud(): revisa la base para /api/salud (Render no manda tráfico a una versión que no responde)
// cuentasPrueba: false (CUENTAS_PRUEBA=no en Render) apaga las cuentas de prueba: no entran ni sus sesiones sirven
export function build({ superadmins = [], estado: cargado, guardar, salud, cuentasPrueba = true, ...opts } = {}) {
  // Número corto por petición: va en el log y en el mensaje de error, para encontrar el caso en Render
  const app = Fastify({ genReqId: () => randomBytes(4).toString('hex'), ...opts })
  // Errores no previstos (500): se registran con su número y el navegador recibe un mensaje sin detalles internos.
  // Los 4xx (validación, ruta inexistente) siguen como los da Fastify
  app.setErrorHandler((err, req, reply) => {
    if (err.statusCode >= 400 && err.statusCode < 500) return reply.send(err)
    req.log.error({ err }, 'error no controlado')
    // También en Registros (super administrador): se busca por el código que vio el usuario
    registrar(req, 'error-servidor', { no: sesiones.get(tokenDe(req))?.no, ok: false, detalle: `${req.id} · ${req.method} ${req.url.split('?')[0]} · ${String(err.message).slice(0, 200)}` })
    return reply.code(500).send({ error: 'Ocurrió un error en el servidor. Si se repite, comparte este código: {codigo}', codigo: req.id })
  })
  // Con base de datos se guarda lo que cambió antes de responder. Las consultas (GET) no se guardan: lo poco que
  // generan (avisos automáticos) se vuelve a generar o se guarda con la siguiente escritura
  if (guardar) {
    app.addHook('onSend', async (req, reply, payload) => {
      if (req.method === 'GET' || !req.url.startsWith('/api/')) return payload
      try {
        await guardar(app.estado)
        return payload
      } catch {
        // Otra instancia más nueva tomó la base (un redeploy): esta ya no guarda y el navegador debe recargar
        reply.code(503).header('content-type', 'application/json; charset=utf-8')
        return JSON.stringify({ error: 'El sistema se actualizó. Recarga la página e intenta de nuevo.' })
      }
    })
  }

  const usuarios = cargado?.usuarios ?? leer('usuarios.json')
  // Super administradores: se agregan o actualizan por correo y conservan su MFA; los que ya no están en la
  // variable pierden el acceso
  const correosSA = superadmins.map((sa) => sa.email.trim().toLowerCase())
  superadmins.forEach((sa, i) => {
    const u = usuarios.find((x) => x.email === correosSA[i])
    if (u) {
      // Integrado a un departamento: sigue como Senior de ese departamento
      Object.assign(u, { name: sa.name, role: u.dept ? u.role : 'sa', sa: true, activo: true })
      if (!coincideSync(u.password, sa.password)) Object.assign(u, { password: hashSync(sa.password), pwdChanged: ahora() })
      return
    }
    let no = Number(sa.no ?? 90001 + i)
    while (usuarios.some((x) => x.no === String(no))) no++
    usuarios.push({
      no: String(no), name: sa.name, email: correosSA[i], role: 'sa', sa: true, dept: null, boss: null,
      shift: 'A', area: 'Administración', pwdChanged: ahora(), password: hashSync(sa.password),
    })
  })
  usuarios.forEach((u) => { if (esSA(u) && !correosSA.includes(u.email)) u.activo = false })
  // Registro de auditoría: quién entra, desde dónde y qué cambia un super administrador.
  // Se guardan los últimos 5000 (también van al log del servidor, que Render guarda)
  const registros = cargado?.registros ?? []
  // IP del equipo: la última que agregó el proxy de Render a X-Forwarded-For (las anteriores las puede inventar
  // quien hace la petición). shortcut: si Render agrega otro salto de proxy, revisar en sus registros cuál es la real
  const ipDe = (req) => req.ips?.[1] ?? req.ip
  const registrar = (req, evento, datos = {}) => {
    const r = {
      id: (registros.at(-1)?.id ?? 0) + 1, at: ahora(), evento, ip: ipDe(req),
      agente: String(req.headers['user-agent'] ?? '').slice(0, 300), ok: true, ...datos,
    }
    registros.push(r)
    if (registros.length > 5000) registros.shift()
    req.log.info({ registro: r }, evento)
  }
  const actividades = cargado?.actividades ?? leer('actividades.json')
  const notificaciones = cargado?.notificaciones ?? leer('notificaciones.json')
  const herencias = cargado?.herencias ?? [] // propuestas de herencia: pendientes de validar y su historial
  const guardadas = cargado?.guardadas ?? [] // tareas guardadas: plantillas personales para reutilizar
  const feedback = cargado?.feedback ?? [] // caja de comentarios para los administradores
  // Archivos e imágenes de feedback y del chat de actividades. shortcut: viven también en memoria (como todo); si
  // crecen a cientos de MB, pasarlos a consultas por petición
  const adjuntos = cargado?.adjuntos ?? []
  // Los de los mockups y los que crea un gerente, que queda como quien lo dirige
  const departamentos = cargado?.departamentos ?? leer('departamentos.json')
  // shortcut: checador simulado (entrada/salida en hora de planta, lunes a viernes, oct–dic 2026); cambiar por el real
  const checador = cargado?.checador ?? leer('checador.json')
  // Códigos de verificación y permisos de recuperación pendientes, por token
  const verificaciones = new Map()
  const recuperaciones = new Map()
  const limpiarVencidos = (mapa) => mapa.forEach((v, k) => v.vence < Date.now() && mapa.delete(k))
  // Nunca se repite un número aunque se borre el último (los avisos y herencias guardan el número)
  const ultimosIds = cargado?.ultimosIds ?? new Map()
  const siguienteId = (lista) => {
    const n = Math.max(ultimosIds.get(lista) ?? 0, ...lista.map((x) => x.id)) + 1
    ultimosIds.set(lista, n)
    return n
  }

  const empleado = (no) => usuarios.find((u) => u.no === no)
  // Acepta correo completo, la parte antes de la @ o el número de empleado
  const buscar = (id) =>
    usuarios.find((u) => u.email === id || u.email.split('@')[0] === id || u.no === id)
  // Departamentos de alguien: el suyo y los que dirige como gerente
  // Ajustes (cargar plantilla, asignar equipo): gerente y Senior; el Full cuando su gerente o un super administrador
  // le da acceso
  const puedeAjustes = (u) => u.role === 'gte' || u.role === 'sr' || (u.role === 'full' && u.ajustes === true)
  const deptosDe = (no) => [...new Set([empleado(no)?.dept, ...departamentos.filter((d) => d.gerente === no).map((d) => d.clave)])]
  // Todos los empleados debajo de `no` en la jerarquía, directos e indirectos; nunca de un departamento ajeno, salvo
  // un gerente a cargo de otro: entra con los departamentos que dirige. `vistos` evita un ciclo si los datos lo tuvieran
  const equipo = (no, depts = deptosDe(no), vistos = new Set([no])) =>
    usuarios.filter((u) => u.boss === no && !vistos.has(u.no) && (depts.includes(u.dept) || u.role === 'gte'))
      .flatMap((u) => {
        vistos.add(u.no)
        return [u, ...equipo(u.no, u.role === 'gte' ? [...new Set([...depts, ...deptosDe(u.no)])] : depts, vistos)]
      })
  // Ayudantes de un líder: técnicos e Ing. Jr de sus departamentos que maneja como a su gente sin ser su encargado
  const ayudantesDe = (u) => {
    const depts = deptosDe(u.no)
    return (u.ayudantes ?? []).map(empleado).filter((a) => a && depts.includes(a.dept) && RANGO[a.role] === 3)
  }
  // Su gente: su equipo en la jerarquía y sus ayudantes, sin repetir
  const gente = (u) => [...new Map([...equipo(u.no), ...ayudantesDe(u)].map((e) => [e.no, e])).values()]
  // A quién puede asignar un encargado: su gente; el gerente, también a sí mismo (y solo él o su gerente lo hacen)
  // Todo encargado (gerente, Senior, Full) se puede asignar actividades a sí mismo
  const asignables = (u) => [u, ...gente(u)]
  // Una actividad heredada queda en el historial (reportes) pero sale de listas e indicadores
  // (una urgente eliminada en su revisión tampoco: queda solo en el historial)
  const vigentes = () => actividades.filter((a) => !a.handedTo && !a.eliminada)
  // Lo del turno: lo que sigue abierto y lo realizado desde `desde`. Sin `desde`, todo
  // Avisos automáticos, una sola vez cada uno:
  // - actividad pendiente o en proceso con fecha anterior a hoy → al ejecutor y a quien la asignó
  // - contraseña que vence en 15 días o menos → a su dueño (otra vez solo si la cambia y vuelve a acercarse)
  // shortcut: se generan al consultar Inicio porque no hay tareas programadas; pasar a un job con la base de datos
  const generarAvisos = (hoy) => {
    renovarRecurrentes(hoy)
    for (const a of vigentes()) {
      // Misma regla de "atrasada" que src/tablero.js (Inicio del gerente): si cambia una, cambiar la otra
      if (a.avisoAtraso || (a.status !== 'pending' && a.status !== 'progress') || a.date >= hoy) continue
      a.avisoAtraso = true
      notificar({ for: a.to, kind: 'overdue', ref: a.id })
      notificar({ for: responsable(a), kind: 'overdue', who: a.to, ref: a.id })
    }
    for (const u of usuarios) {
      const dias = diasPassword(u)
      if (dias > 15 || u.avisoPassword === u.pwdChanged) continue
      u.avisoPassword = u.pwdChanged
      notificar({ for: u.no, kind: 'password', count: Math.max(dias, 0) })
    }
  }
  // Recurrentes: la última copia de cada una lleva la recurrencia. Cuando su siguiente fecha ya llegó, la
  // recurrencia pasa a una copia nueva pendiente con la fecha más reciente que toca (no se crean las de días
  // sin entrar al sistema); la anterior queda como una tarea normal (si no se hizo, cuenta como atrasada).
  // Una heredada (handedTo) sigue renovándose para su dueño. Sin aviso: llega a su lista cada periodo
  const renovarRecurrentes = (hoy) => {
    for (const a of actividades.filter((x) => x.recurrencia)) {
      let fecha = a.date
      for (let f = siguienteFecha(fecha, a.recurrencia, a.diaMes); f <= hoy; f = siguienteFecha(f, a.recurrencia, a.diaMes)) fecha = f
      if (fecha === a.date) continue
      const { to, by, shift, text, mgr, prioridad, criticidad, propia, recurrencia, diaMes } = a
      actividades.push({
        id: siguienteId(actividades), to, by, date: fecha, shift, at: ahora(), text, mgr, note: '', pct: 0, status: 'pending',
        ...(prioridad && { prioridad }), ...(criticidad && { criticidad }), ...(propia && { propia }), recurrencia, ...(diaMes && { diaMes }),
      })
      delete a.recurrencia
      delete a.diaMes
    }
  }
  // Al cambiar la contraseña el aviso de "vence en N días" ya no aplica: se marca como leído, y se cierran
  // las demás sesiones abiertas de esa persona (conservar: la sesión desde la que la cambió, si la hay)
  const cambiarPassword = async (u, password, conservar) => {
    Object.assign(u, { password: await hashPassword(password), pwdChanged: ahora() })
    delete u.debeCambiar
    notificaciones.filter((n) => n.for === u.no && n.kind === 'password').forEach((n) => (n.read = true))
    sesiones.forEach((s, token) => s.no === u.no && token !== conservar && sesiones.delete(token))
  }
  const urgenteAbierta = (a) => a.prioridad === 'urgente' && !a.cerrada && a.status !== 'done'
  const delTurno = (acts, desde) =>
    desde ? acts.filter((a) => a.status !== 'done' || Date.parse(a.doneAt ?? a.at) >= Date.parse(desde)) : acts
  // Cada quien conserva sus últimas 200: el Buzón no muestra más y así la lista no crece para siempre
  const MAX_NOTIFICACIONES = 200
  const notificar = (n) => {
    notificaciones.push({ id: siguienteId(notificaciones), at: ahora(), read: false, ...n })
    const suyas = notificaciones.filter((x) => x.for === n.for)
    if (suyas.length > MAX_NOTIFICACIONES) notificaciones.splice(notificaciones.indexOf(suyas[0]), 1)
  }
  // A quién se avisa de una actividad: quien la asignó, o el encargado del empleado si la registró él mismo
  const responsable = (a) => (a.propia ? empleado(a.to).boss : a.by)
  // Validación de fin de turno: una urgente que llegó a su cierre queda fija en su estado (sin cambios ni herencia);
  // si no llegó al 100 % queda incompleta y se avisa al empleado y a su encargado.
  // shortcut: se revisa en cada petición porque no hay tareas programadas; pasar a un job con la base de datos
  const cerrarUrgentes = () => {
    for (const a of actividades) {
      if (a.prioridad !== 'urgente' || a.cerrada || Date.now() < Date.parse(a.cierreTurno)) continue
      a.cerrada = true
      if (a.status === 'done') continue
      a.status = 'incomplete'
      notificar({ for: a.to, kind: 'urgent-closed', ref: a.id })
      notificar({ for: responsable(a), kind: 'urgent-closed', who: a.to, ref: a.id })
    }
  }
  app.addHook('onRequest', async () => cerrarUrgentes())

  const conEmpleado = (handler) => async (req, reply) => {
    const u = empleado(req.params.no)
    if (!u) return reply.code(404).send({ error: 'Empleado no encontrado.' })
    return handler(u, req, reply)
  }

  const sesion = (u) => ({
    no: u.no, name: u.name, role: u.role, sa: esSA(u), dept: u.dept, shift: u.shift, area: u.area, encargado: esEncargado(u), ajustes: puedeAjustes(u),
    ...(u.debeCambiar && { debeCambiar: true }),
  })

  // Sesiones: token aleatorio en una cookie HttpOnly (el JavaScript de la página no la puede leer) y SameSite=Strict
  // (otros sitios no la mandan). Sin Max-Age: se borra al cerrar el navegador, útil en equipos compartidos de planta.
  // Con DATABASE_URL se guardan en PostgreSQL y sobreviven a un reinicio; sin ella viven en memoria
  const sesiones = cargado?.sesiones ?? new Map()
  const DURACION_SESION = 12 * 3_600_000 // sin actividad; se renueva con cada uso
  const tokenDe = (req) => req.headers.cookie?.match(/(?:^|;\s*)sesion=([^;]+)/)?.[1]
  const cookie = (req, valor, extra = '') =>
    `sesion=${valor}; HttpOnly; SameSite=Strict; Path=/${req.protocol === 'https' ? '; Secure' : ''}${extra}`
  const apagada = (u) => u.prueba && !cuentasPrueba
  const PUBLICAS = new Set([
    '/api/login', '/api/login/verificar', '/api/login/nuevo-qr', '/api/logout',
    '/api/registro', '/api/recuperar', '/api/recuperar/cambiar', '/api/deptos', '/api/salud', '/api/errores',
  ])
  const abrirSesion = (req, reply, u) => {
    limpiarVencidos(sesiones)
    const id = randomUUID()
    sesiones.set(id, { no: u.no, vence: Date.now() + DURACION_SESION })
    reply.header('set-cookie', cookie(req, id))
    return sesion(u)
  }
  app.addHook('preHandler', async (req, reply) => {
    if (!req.url.startsWith('/api/') || PUBLICAS.has(req.routeOptions.url)) return
    const s = sesiones.get(tokenDe(req))
    if (!s || s.vence < Date.now() || !empleado(s.no) || apagada(empleado(s.no))) {
      return reply.code(401).send({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', sesion: false })
    }
    // Se renueva a lo más cada 5 min: así una consulta no reescribe la sesión en la base cada vez
    if (s.vence - Date.now() < DURACION_SESION - 5 * 60_000) s.vence = Date.now() + DURACION_SESION
    req.sesion = s
    // El número que manda el navegador (en la dirección o en "por") tiene que ser el de la sesión
    const quien = req.params?.no ?? req.body?.por
    // otraCuenta: en otra pestaña del mismo navegador se entró con otra cuenta (comparten la cookie)
    if (quien && quien !== s.no) return reply.code(403).send({ error: 'Solo puedes actuar con tu propia cuenta.', otraCuenta: true })
    const yo = empleado(s.no)
    // Con contraseña temporal solo se puede cambiarla (o salir)
    if (yo.debeCambiar && !SIN_CAMBIO.has(req.routeOptions.url)) {
      return reply.code(403).send({ error: 'Cambia tu contraseña temporal para continuar.', debeCambiar: true })
    }
    // Por la ruta que atendió la petición, no por la dirección escrita (que puede venir con // o codificada)
    const ruta = req.routeOptions.url ?? ''
    if (ruta.startsWith('/api/admin/') && !esSA(yo)) return reply.code(403).send({ error: 'Solo un super administrador.' })
    // Y el super administrador solo administra: nada de las funciones de gerencia ni de los empleados
    // Salvo que un gerente lo haya integrado a su departamento: ahí trabaja como Senior
    if (esSA(yo) && !yo.dept && !ruta.startsWith('/api/admin/') && !RUTAS_SA.has(ruta)) {
      return reply.code(403).send({ error: 'El super administrador solo usa la administración.' })
    }
  })
  const RUTAS_SA = new Set(['/api/sesion', '/api/inicio/:no', '/api/perfil/:no', '/api/perfil/:no/foto', '/api/perfil/:no/password',
    '/api/notificaciones/:no', '/api/notificaciones/:no/leidas', '/api/notificaciones/:no/:id/leida', '/api/fotos/:empleado',
    '/api/feedback/:no', '/api/feedback', '/api/feedback/:id/mensajes', '/api/feedback/:id', '/api/adjuntos/:id',
    '/api/departamentos/:clave/plantilla'])
  const SIN_CAMBIO = new Set(['/api/sesion', '/api/perfil/:no/password'])

  // Paso 1: usuario y contraseña. Si son correctos se genera el código del paso 2
  // 10 contraseñas incorrectas seguidas desde la misma IP para el mismo usuario bloquean 15 minutos
  const fallosLogin = new Map()
  const cambiosEstado = new Map() // actividad → cambios de estado recientes del técnico / Ing. Jr
  const BLOQUEO = 15 * 60_000
  // Intentos fallidos por IP y cuenta: contraseña, código de la app y recuperar comparten el mismo bloqueo
  const claveFallos = (req, cuenta) => `${ipDe(req)}|${cuenta}`
  const bloqueado = (clave) => { limpiarVencidos(fallosLogin); return fallosLogin.get(clave)?.n >= 10 }
  const fallar = (clave) => fallosLogin.set(clave, { n: (fallosLogin.get(clave)?.n ?? 0) + 1, vence: Date.now() + BLOQUEO })
  app.post('/api/login', { schema: loginSchema }, async (req, reply) => {
    const usuario = req.body.usuario.trim().toLowerCase()
    const u = buscar(usuario)
    // Por la cuenta encontrada, no por lo escrito: número, correo y usuario del correo son la misma cuenta
    const clave = claveFallos(req, u?.no ?? usuario)
    if (bloqueado(clave)) return reply.code(429).send({ error: 'Demasiados intentos. Espera 15 minutos.' })
    if (!(await passwordCorrecta(u?.password, req.body.password))) {
      registrar(req, 'login-fallido', { no: u?.no, usuario: usuario.slice(0, 100), ok: false })
      fallar(clave)
      return reply.code(401).send({ error: 'Usuario o contraseña incorrectos.' })
    }
    if (u.activo === false || apagada(u)) {
      registrar(req, 'login-bloqueado', { no: u.no, ok: false })
      return reply.code(403).send({ error: 'Tu cuenta no tiene acceso al sistema. Habla con un administrador.' })
    }
    // El super administrador entra solo por su acceso (oculto en el login); por los otros, o un no-SA por el suyo,
    // la respuesta es la misma que con una contraseña mala: no se revela que existe ni quién lo es
    const { tipo } = req.body
    if (esSA(u) !== (tipo === 'admin')) {
      registrar(req, 'login-acceso', { no: u.no, tipo, ok: false })
      fallar(clave) // cuenta igual que una contraseña mala: si no, el bloqueo delataría la contraseña correcta
      return reply.code(401).send({ error: 'Usuario o contraseña incorrectos.' })
    }
    const gerencia = esEncargado(u)
    if (tipo && tipo !== 'admin' && (tipo === 'gerencia') !== gerencia) {
      return reply.code(403).send({ error: gerencia ? 'Esta cuenta es de Gerencia: entra por ese acceso.' : 'Esta cuenta es de Jr / Técnico: entra por ese acceso.' })
    }
    // Las cuentas de prueba (datos de los mockups) entran sin el código de la app para revisiones rápidas;
    // con usuarios reales se apagan con CUENTAS_PRUEBA=no (ver apagada)
    if (u.prueba) {
      registrar(req, 'login', { no: u.no, detalle: 'cuenta de prueba, sin código de la app' })
      fallosLogin.delete(clave)
      return abrirSesion(req, reply, u) // sin token: ya es la sesión
    }
    limpiarVencidos(verificaciones)
    const id = randomUUID()
    // Primera vez: se genera la clave de su app autenticadora y queda guardada al verificar el primer código.
    // Si alguien pierde el teléfono, un super administrador le reinicia el MFA y lo vuelve a vincular.
    // shortcut: el alta va con la contraseña como único respaldo; agregar códigos de respaldo
    const alta = !u.totp && aBase32(randomBytes(20))
    verificaciones.set(id, { no: u.no, intentos: 0, vence: Date.now() + 5 * 60_000, ...(alta && { alta }) })
    if (!alta) return { token: id, qrRestantes: QR_NUEVOS - (u.qrNuevos ?? 0) }
    return { token: id, ...qrDe(u, alta) }
  })

  const qrDe = (u, secreto) => {
    const cuenta = encodeURIComponent(`${APP_MFA}:${u.email}`)
    return { secreto, uri: `otpauth://totp/${cuenta}?secret=${secreto}&issuer=${encodeURIComponent(APP_MFA)}` }
  }
  // Nuevo QR (cambió de celular o borró la cuenta de la app): ya con la contraseña correcta (paso 1), genera otra
  // clave para volver a vincular. Solo se guarda al verificar su primer código, y cada cuenta tiene 3; después, un
  // super administrador le reinicia el MFA. Queda en Registros
  const QR_NUEVOS = 3
  app.post('/api/login/nuevo-qr', { schema: { body: objeto(['token'], { token }) } }, async (req, reply) => {
    const v = verificaciones.get(req.body.token)
    if (!v || v.vence < Date.now()) return reply.code(401).send({ error: 'El código expiró. Vuelve a iniciar sesión.' })
    const u = empleado(v.no)
    if (!u.totp) return reply.code(409).send({ error: 'Tu cuenta aún no tiene la app vinculada: escanea el QR que se muestra.' })
    if ((u.qrNuevos ?? 0) >= QR_NUEVOS) {
      return reply.code(409).send({ error: 'Ya usaste tus 3 QR nuevos: pide a un super administrador que reinicie tu verificación en dos pasos.' })
    }
    // Por verificación, a lo más 3 pedidos (sin vincular no cuentan para el límite de la cuenta, pero no se abusa)
    if ((v.pedidos ?? 0) >= QR_NUEVOS) return reply.code(429).send({ error: 'Demasiados intentos. Vuelve a iniciar sesión.' })
    Object.assign(v, { alta: aBase32(randomBytes(20)), nuevoQr: true, pedidos: (v.pedidos ?? 0) + 1 })
    registrar(req, 'mfa-nuevo-qr', { no: u.no, detalle: 'pidió un QR nuevo' })
    return { ...qrDe(u, v.alta), qrRestantes: QR_NUEVOS - (u.qrNuevos ?? 0) - 1 }
  })

  // Paso 2: el código de 6 dígitos. Expira a los 5 minutos y admite 5 intentos
  app.post('/api/login/verificar', { schema: verificarSchema }, async (req, reply) => {
    const v = verificaciones.get(req.body.token)
    if (!v || v.vence < Date.now()) {
      verificaciones.delete(req.body.token)
      return reply.code(401).send({ error: 'El código expiró. Vuelve a iniciar sesión.' })
    }
    const u = empleado(v.no)
    const paso = pasoDelCodigo(v.alta ?? u.totp, req.body.codigo, u.totpPaso)
    if (paso === undefined) {
      registrar(req, 'mfa-fallido', { no: u.no, ok: false })
      // También cuenta para el bloqueo del login: así no se puede pedir otra verificación y seguir probando
      fallar(claveFallos(req, u.no))
      if (++v.intentos >= 5) {
        verificaciones.delete(req.body.token)
        return reply.code(401).send({ error: 'Demasiados intentos. Vuelve a iniciar sesión.' })
      }
      return reply.code(401).send({ error: 'Código incorrecto.' })
    }
    verificaciones.delete(req.body.token)
    fallosLogin.delete(claveFallos(req, u.no)) // el contador vuelve a cero solo al entrar de verdad
    Object.assign(u, { totpPaso: paso }, v.alta && { totp: v.alta }, v.nuevoQr && { qrNuevos: (u.qrNuevos ?? 0) + 1 })
    registrar(req, 'login', { no: u.no, detalle: v.nuevoQr ? 'volvió a vincular su app con un QR nuevo' : v.alta ? 'vinculó su app autenticadora' : 'con código de la app' })
    return abrirSesion(req, reply, u)
  })

  // Al recargar la página: quién es la sesión de esta cookie
  app.get('/api/sesion', async (req) => sesion(empleado(req.sesion.no)))

  app.post('/api/logout', async (req, reply) => {
    const s = sesiones.get(tokenDe(req))
    if (s) registrar(req, 'logout', { no: s.no })
    sesiones.delete(tokenDe(req))
    reply.header('set-cookie', cookie(req, '', '; Max-Age=0'))
    return { ok: true }
  })

  // La persona ya viene en la plantilla (por registrar): si su número y correo coinciden, elige su contraseña y en su
  // primer login vincula su app. Si no coinciden, se registra el intento para que un super administrador lo revise
  app.post('/api/registro', { schema: registroSchema }, async (req, reply) => {
    const clave = claveFallos(req, 'registro')
    if (bloqueado(clave)) return reply.code(429).send({ error: 'Demasiados intentos. Espera 15 minutos.' })
    const { no, password } = req.body
    const email = req.body.email.trim().toLowerCase()
    const u = empleado(no)
    if (!u || u.email !== email || esSA(u)) {
      fallar(clave)
      registrar(req, 'registro-rechazado', { usuario: no, detalle: email.slice(0, 100), ok: false })
      return reply.code(403).send({ error: 'Tus datos no coinciden con la plantilla de tu departamento. Comunícate con los administradores para verificar la plantilla.' })
    }
    if (!u.porRegistrar) return reply.code(409).send({ error: 'Ya tienes cuenta: inicia sesión o recupera tu contraseña.' })
    Object.assign(u, { password: await hashPassword(password), pwdChanged: ahora() })
    delete u.porRegistrar
    registrar(req, 'registro', { no })
    return reply.code(201).send({ ok: true })
  })

  // Número, correo y el código de la app autenticadora: el número y el correo los conocen los compañeros.
  // Sin app vinculada (cuenta nueva) no se recupera sola: quien la recuperara vincularía su propia app
  app.post('/api/recuperar', { schema: recuperarSchema }, async (req, reply) => {
    const clave = claveFallos(req, `recuperar:${req.body.no}`) // por cuenta: en planta muchos comparten la misma IP
    if (bloqueado(clave)) return reply.code(429).send({ error: 'Demasiados intentos. Espera 15 minutos.' })
    const u = empleado(req.body.no)
    if (!u || u.email !== req.body.email.trim().toLowerCase()) {
      fallar(clave)
      return reply.code(400).send({ error: 'Número de empleado y correo no coinciden con un registro.' })
    }
    if (apagada(u)) return reply.code(403).send({ error: 'Tu cuenta no tiene acceso al sistema. Habla con un administrador.' })
    if (!u.prueba) {
      if (!u.totp) return reply.code(403).send({ error: 'Tu cuenta aún no tiene la app autenticadora: pide a un super administrador que restablezca tu contraseña.' })
      const paso = req.body.codigo && pasoDelCodigo(u.totp, req.body.codigo, u.totpPaso)
      if (paso === undefined) {
        fallar(clave)
        registrar(req, 'mfa-fallido', { no: u.no, ok: false, detalle: 'al recuperar la contraseña' })
        return reply.code(401).send({ error: 'Escribe el código de 6 dígitos de tu app autenticadora.' })
      }
      u.totpPaso = paso // un código no sirve dos veces
    }
    limpiarVencidos(recuperaciones)
    const id = randomUUID()
    recuperaciones.set(id, { no: u.no, vence: Date.now() + 15 * 60_000 })
    return { token: id, name: u.name, no: u.no, email: u.email }
  })

  app.post('/api/recuperar/cambiar', { schema: cambiarSchema }, async (req, reply) => {
    const r = recuperaciones.get(req.body.token)
    recuperaciones.delete(req.body.token) // un solo uso
    if (!r || r.vence < Date.now()) return reply.code(401).send({ error: 'El permiso expiró. Vuelve a validar tus datos.' })
    await cambiarPassword(empleado(r.no), req.body.password)
    registrar(req, 'password-recuperada', { no: r.no })
    return { ok: true }
  })

  // Rate de aprobación: % de las actividades de los últimos 30 días realizadas a tiempo, es decir a más tardar el
  // día que les tocaba (en la hora local de quien consulta). Las de hoy que siguen abiertas aún no cuentan;
  // una heredada a otro cuenta como no realizada por quien la tenía. null: sin actividades en el periodo
  const rateDe = (no, { hoy, zona }) => {
    const desde = sumarDias(hoy, -30)
    const cuentan = actividades.filter((a) =>
      a.to === no && a.date >= desde && a.date <= hoy && (a.status === 'done' || a.date < hoy))
    if (!cuentan.length) return null
    const diaLocal = (iso) => new Date(iso).toLocaleDateString('en-CA', { timeZone: zona })
    const aTiempo = cuentan.filter((a) => a.status === 'done' && diaLocal(a.doneAt ?? a.at) <= a.date)
    return Math.round((aTiempo.length / cuentan.length) * 100)
  }
  // Con hoy y zona válidos se agrega el rate; sin ellos no (Registro, Registrar actividad, Reportes no lo usan)
  const conRateDe = (query) => (query.hoy && query.zona ? (no) => ({ rate: rateDe(no, query) }) : () => ({}))
  app.addHook('preHandler', async (req, reply) => {
    if (req.query?.zona && !zonaValida(req.query.zona)) return reply.code(400).send({ error: 'Zona horaria no válida.' })
  })

  // Registro (sin sesión): a quién se puede elegir como encargado
  app.get('/api/salud', async () => {
    await salud?.()
    return { ok: true }
  })

  // Errores del navegador (pantalla rota, promesa sin atender): quedan en el log de Render con quién y dónde.
  // Público (puede fallar antes de entrar); hasta 10 por IP cada 15 min para que nadie llene el log
  const errorSchema = { body: objeto(['mensaje'], { mensaje: texto(500), pila: { type: 'string', maxLength: 4000 }, ruta: { type: 'string', maxLength: 200 } }) }
  app.post('/api/errores', { schema: errorSchema }, async (req, reply) => {
    const clave = claveFallos(req, 'errores-navegador')
    if (!bloqueado(clave)) {
      fallar(clave)
      req.log.warn({ navegador: req.body, no: sesiones.get(tokenDe(req))?.no, agente: req.headers['user-agent'] }, 'error en el navegador')
      registrar(req, 'error-navegador', { no: sesiones.get(tokenDe(req))?.no, ok: false, detalle: `${req.body.ruta ?? ''} · ${req.body.mensaje}`.slice(0, 300) })
    }
    return reply.code(204).send()
  })

  // Catálogo de departamentos (Registro, sin sesión)
  app.get('/api/deptos', async () => departamentos.map(({ clave, nombre, gerente }) => ({ clave, nombre, gerente })))

  // La plantilla de los departamentos de quien consulta (el suyo y los que dirige): ningún departamento ve a otro
  app.get('/api/departamentos', { schema: conRate }, async (req, reply) => {
    if (!esEncargado(empleado(req.sesion.no))) return reply.code(403).send({ error: 'Solo los encargados ven la plantilla.' })
    const rate = conRateDe(req.query)
    const depts = deptosDe(req.sesion.no)
    const gerente = puedeAjustes(empleado(req.sesion.no))
    return usuarios
      .filter((u) => depts.includes(u.dept))
      // El correo y si ya se registró, solo para quien corrige la plantilla (Ajustes); el encargado, para Asignar equipo
      .map(({ no, name, role, dept, shift, area, email, boss, porRegistrar, ajustes, ajustesPedido }) => ({
        no, name, role, dept, shift, area, boss, ...rate(no),
        ...(gerente && { email, porRegistrar: !!porRegistrar, ajustes: !!ajustes, ajustesPedido: !!ajustesPedido }),
      }))
      .sort((a, b) => RANGO[a.role] - RANGO[b.role] || a.name.localeCompare(b.name))
  })

  // Un gerente crea un departamento y queda como quien lo dirige
  // Clave legible a partir del nombre ("Calidad de Proceso" → calidad-de-proce), única
  const claveNueva = (nombre) => {
    const base = nombre.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'depto'
    let clave = base
    // "pruebas" queda reservada para las cuentas de prueba: un departamento real llamado así es pruebas-2
    for (let i = 2; clave === 'pruebas' || departamentos.some((d) => d.clave === clave); i++) clave = `${base.slice(0, 16)}-${i}`
    return clave
  }
  app.post('/api/departamentos', { schema: crearDeptoSchema }, async (req, reply) => {
    const yo = empleado(req.body.por)
    if (yo?.role !== 'gte') return reply.code(403).send({ error: 'Solo un gerente crea departamentos.' })
    const nombre = req.body.nombre.trim().replace(/\s+/g, ' ')
    if (departamentos.some((d) => d.nombre.toLowerCase() === nombre.toLowerCase())) {
      return reply.code(409).send({ error: 'Ya existe un departamento con ese nombre.' })
    }
    const d = { clave: claveNueva(nombre), nombre, gerente: yo.no }
    departamentos.push(d)
    return reply.code(201).send({ clave: d.clave, nombre })
  })

  // Editar el nombre o borrar un departamento: solo el gerente que lo dirige. Se borra vacío (sin personas) y nunca el
  // suyo propio; la clave no cambia, así lo guardado sigue apuntando a él
  const dirige = (req, reply) => {
    const d = departamentos.find((x) => x.clave === req.params.clave)
    if (!d) { reply.code(404).send({ error: 'Ese departamento no existe.' }); return null }
    if (d.gerente !== req.body.por) { reply.code(403).send({ error: 'Solo el gerente que dirige el departamento lo cambia.' }); return null }
    return d
  }
  const deptoSchema = { params: { type: 'object', properties: { clave: claveDepto } } }
  app.patch('/api/departamentos/:clave', { schema: { ...deptoSchema, body: crearDeptoSchema.body } }, async (req, reply) => {
    const d = dirige(req, reply)
    if (!d) return
    const nombre = req.body.nombre.trim().replace(/\s+/g, ' ')
    if (departamentos.some((x) => x !== d && x.nombre.toLowerCase() === nombre.toLowerCase())) {
      return reply.code(409).send({ error: 'Ya existe un departamento con ese nombre.' })
    }
    d.nombre = nombre
    return { clave: d.clave, nombre }
  })
  app.delete('/api/departamentos/:clave', { schema: { ...deptoSchema, body: objeto(['por'], { por: noEmpleado }) } }, async (req, reply) => {
    const d = dirige(req, reply)
    if (!d) return
    if (usuarios.some((u) => u.dept === d.clave)) return reply.code(409).send({ error: 'Tiene personas: muévelas o quítalas de la plantilla antes de borrarlo.' })
    departamentos.splice(departamentos.indexOf(d), 1)
    return { ok: true }
  })

  // Plantilla del departamento: el gerente sube a su gente (Excel o CSV, leído en el navegador) y aquí se valida
  // todo junto; si una fila tiene error no se guarda nada. Con soloRevisar solo responde qué haría cada fila.
  // Las personas nuevas no tienen contraseña: la crean con "¿Olvidaste tu contraseña?" (número y correo)
  app.post('/api/departamentos/:clave/plantilla', { schema: plantillaSchema }, async (req, reply) => {
    const { clave } = req.params
    const { por, filas, soloRevisar } = req.body
    const yo = empleado(por)
    if (!departamentos.some((d) => d.clave === clave)) return reply.code(404).send({ error: 'Departamento no encontrado.' })
    if (!yo || !(esSA(yo) || (puedeAjustes(yo) && deptosDe(por).includes(clave)))) {
      return reply.code(403).send({ error: 'Solo el gerente o un Senior del departamento (o un Full con acceso) carga su plantilla.' })
    }
    const enArchivo = new Map(filas.map((f) => [f.no, f]))
    const correo = (f) => (f.email ?? '').trim().toLowerCase() || null
    const resultado = filas.map((f, i) => {
      const actual = empleado(f.no)
      const jefe = enArchivo.get(f.boss) ?? empleado(f.boss) // puede venir en el mismo archivo
      const jefeDelDepto = jefe && (f.boss === por || enArchivo.has(f.boss) || jefe.dept === clave)
      // Siempre a cargo de alguien de mayor puesto, y sin dejar a nadie a cargo de alguien de igual o menor
      // puesto: así la jerarquía nunca hace ciclos
      const rangoOk = jefe && lidera(jefe.role, f.role) &&
        usuarios.every((u) => u.boss !== f.no || enArchivo.has(u.no) || lidera(f.role, u.role))
      // Un super administrador puede ir en la plantilla (como gerente) del primer departamento que lo integre
      const sa = esSA(actual)
      const error =
        filas.findIndex((x) => x.no === f.no) !== i ? 'Número repetido en el archivo.'
          : f.no === por ? 'Tú no vas en la plantilla: ya diriges el departamento.'
          : sa && actual.dept && actual.dept !== clave ? 'Ese super administrador ya está en otro departamento.'
          : sa && (f.email ?? '').trim().toLowerCase() !== actual.email ? 'Un super administrador entra con su correo.'
          : actual && !sa && actual.dept !== clave ? 'Ese número es de otro departamento.'
          : correo(f) && (usuarios.some((u) => u.email === correo(f) && u.no !== f.no) ||
            filas.findIndex((x) => correo(x) === correo(f)) !== i) ? 'Ese correo ya lo usa otra persona.'
          : !jefeDelDepto ? 'El encargado no existe en este departamento.'
          : !rangoOk ? 'El encargado debe ser Ing. Full, Senior o Gerente, de mayor puesto que la persona.'
          : null
      return { no: f.no, name: f.name, accion: actual ? 'actualizar' : 'crear', error }
    })
    const conError = resultado.filter((r) => r.error).length
    if (soloRevisar || conError) return reply.code(conError && !soloRevisar ? 400 : 200).send({ filas: resultado, conError })
    // Las nuevas quedan por registrar: cada persona se registra con su número y correo (ver /api/registro)
    let creados = 0
    for (const f of filas) {
      const actual = empleado(f.no)
      // Sin correo en la fila: se conserva el que ya tenía (solo el personal temporal queda sin correo)
      const datos = { name: f.name.trim(), email: correo(f) ?? actual?.email ?? null, role: f.role, shift: f.shift, boss: f.boss, dept: clave }
      // Del super administrador no se toca su nombre ni su correo: vienen de SUPERADMINS
      if (actual && esSA(actual)) Object.assign(actual, { role: 'gte', shift: f.shift, boss: null, dept: clave }, f.area?.trim() && { area: f.area.trim() })
      else if (actual) Object.assign(actual, datos, f.area?.trim() && { area: f.area.trim() })
      else {
        usuarios.push({ no: f.no, ...datos, area: f.area?.trim() || '', pwdChanged: ahora(), password: null, porRegistrar: true })
        creados++
      }
    }
    // El área vacía se hereda del encargado, ya con todos guardados
    for (const f of filas) { const u = empleado(f.no); if (!u.area) u.area = empleado(u.boss)?.area ?? '' }
    return { filas: resultado, conError: 0, creados, actualizados: resultado.length - creados }
  })

  app.get('/api/perfil/:no', { schema: { ...porEmpleado, querystring: consulta } }, conEmpleado((u, req) => {
    const { no, name, role, dept, shift, area, email, pwdChanged, boss } = u
    return {
      no, name, role, dept, shift, area, email, pwdChanged, ...conRateDe(req.query)(no),
      bossName: empleado(boss)?.name, bossRole: empleado(boss)?.role, diasPassword: diasPassword(u),
    }
  }))

  // Foto de perfil: la imagen ya viene recortada a 256 px desde el navegador (unos 20 kB, data URL JPEG/PNG/WebP).
  // Se guarda con el usuario y se sirve aparte (/api/fotos) para no cargarla en cada lista
  const fotoSchema = { ...porEmpleado, body: objeto(['foto'], { foto: { type: 'string', maxLength: 300_000, pattern: '^data:image/(jpeg|png|webp);base64,[A-Za-z0-9+/=]+$' } }) }
  app.post('/api/perfil/:no/foto', { schema: fotoSchema }, conEmpleado((u, req) => {
    u.foto = req.body.foto
    return { ok: true }
  }))
  app.delete('/api/perfil/:no/foto', { schema: porEmpleado }, conEmpleado((u) => {
    delete u.foto
    return { ok: true }
  }))
  // Con sesión, cualquiera ve la foto de cualquiera (como su nombre). 404 si no tiene: se muestran sus iniciales.
  // Unos minutos de caché; quien la cambia la ve al momento porque su navegador pide otra versión (?v=)
  app.get('/api/fotos/:empleado', { schema: { params: { type: 'object', properties: { empleado: noEmpleado } } } }, async (req, reply) => {
    const foto = empleado(req.params.empleado)?.foto
    reply.header('cache-control', 'private, max-age=300')
    if (!foto) return reply.code(404).send({ error: 'Sin foto.' })
    const [, tipo, datos] = foto.match(/^data:(image\/\w+);base64,(.+)$/)
    return reply.type(tipo).send(Buffer.from(datos, 'base64'))
  })
  app.post('/api/perfil/:no/password', { schema: cambiarPropiaSchema }, conEmpleado(async (u, req, reply) => {
    if (!(await passwordCorrecta(u.password, req.body.actual))) return reply.code(401).send({ error: 'La contraseña actual no es correcta.' })
    if (req.body.nueva === req.body.actual) return reply.code(400).send({ error: 'La nueva contraseña debe ser distinta de la actual.' })
    await cambiarPassword(u, req.body.nueva, tokenDe(req))
    registrar(req, 'password-cambiada', { no: u.no })
    return { ok: true }
  }))

  app.get('/api/inicio/:no', { schema: conDesde }, conEmpleado((u, req) => {
    // Un reloj mal puesto en el navegador marcaría como atrasado todo y avisaría a todos, sin vuelta atrás:
    // solo se aceptan fechas a un día o menos de la del servidor (cubre cualquier zona horaria)
    if (req.query.hoy && hoyValido(req.query.hoy)) generarAvisos(req.query.hoy)
    // El encargado ve las suyas y las de su equipo; el ejecutor, solo las suyas
    const alcance = esEncargado(u) ? [u.no, ...gente(u).map((e) => e.no)] : [u.no]
    const acts = delTurno(vigentes().filter((a) => alcance.includes(a.to)), req.query.desde)
    return {
      diasPassword: diasPassword(u),
      asignadas: acts.length,
      realizadas: acts.filter((a) => a.status === 'done').length,
      abiertas: acts.filter((a) => a.status === 'pending' || a.status === 'incomplete').length,
      // % realizadas (ya no hay porcentaje por actividad); null: sin actividades
      avance: acts.length ? Math.round((acts.filter((a) => a.status === 'done').length / acts.length) * 100) : null,
      notificaciones: notificaciones
        .filter((n) => n.for === u.no)
        // Por fecha y no por id: el Buzón agrupa por día y los datos pueden llegar fuera de orden
        .sort((a, b) => b.at.localeCompare(a.at) || b.id - a.id)
        // Las de una actividad eliminada desde el tablero ya no se muestran
        .filter((n) => !n.ref || actividades.some((x) => x.id === n.ref))
        .map((n) => {
          const a = actividades.find((x) => x.id === n.ref)
          return {
            id: n.id,
            kind: n.kind,
            who: empleado(n.who)?.name,
            whoNo: n.who, // para su foto
            actividad: a?.text ?? n.texto, // una eliminada ya no existe: el aviso guarda su texto
            motivo: n.motivo,
            nuevo: n.nuevo && empleado(n.nuevo)?.name, // jerarquía: su nuevo encargado
            activityTo: a?.to, // de quién es la actividad: decide si se abre Mis actividades o Monitoreo
            urgente: a?.prioridad === 'urgente',
            count: n.count,
            columna: n.columna, // solicitudes de cambio en el tablero
            at: n.at,
            read: n.read,
          }
        }),
    }
  }))

  // Asistencia: la primera vez que la persona abre la app en el día queda su entrada (fecha y hora de su equipo,
  // validadas contra el reloj del servidor). Las siguientes veces del mismo día no cambia nada
  const asistenciaSchema = { ...porEmpleado, body: objeto(['hoy', 'hora'], { hoy: { type: 'string', format: 'date' }, hora: { type: 'string', pattern: '^([01]\\d|2[0-3]):[0-5]\\d$' } }) }
  app.post('/api/asistencia/:no', { schema: asistenciaSchema }, conEmpleado((u, req, reply) => {
    const { hoy, hora } = req.body
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    if (esSA(u) && !u.dept) return { nueva: false }
    // Turno 3 (nocturno): al abrir la app en la mañana para marcar su salida sigue en la jornada de ayer
    const abierta = jornadaAbierta(u, hoy)
    if (abierta && abierta.date < hoy && hora < '12:00') return { nueva: false, ...jornada(abierta) }
    const marca = checador.find((r) => r.no === u.no && r.date === hoy)
    if (marca) return { nueva: false, ...jornada(marca) }
    const nueva = { no: u.no, date: hoy, entrada: hora, salida: '' } // la salida la marca con el botón
    checador.push(nueva)
    return { nueva: true, ...jornada(nueva) }
  }))
  const jornada = (r) => ({ fecha: r.date, entrada: r.entrada, salida: r.salida || null, extraPlan: r.extraPlan ?? 0 })
  // La jornada sin salida más reciente (de hoy, o de ayer si es del turno nocturno)
  const jornadaAbierta = (u, hoy) => checador.findLast((r) => r.no === u.no && !r.salida && (r.date === hoy || (u.shift === 'C' && r.date === sumarDias(hoy, -1))))
  // Salida: el botón "Marcar salida" (desde 30 min antes del fin del turno). Devuelve el tiempo extra que contó
  app.post('/api/salida/:no', { schema: asistenciaSchema }, conEmpleado((u, req, reply) => {
    const { hoy, hora } = req.body
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    const r = jornadaAbierta(u, hoy)
    if (!r) return reply.code(409).send({ error: sinJornada(u, hoy) })
    r.salida = hora
    return { ...jornada(r), extra: tiempoExtra(r, u.shift) }
  }))
  const sinJornada = (u, hoy) => (checador.some((x) => x.no === u.no && x.date === hoy) ? 'Ya marcaste tu salida de hoy.' : 'No hay entrada de hoy: abre la app al llegar para marcarla.')
  // Tiempo extra que el empleado se quedará (se puede corregir hasta marcar la salida)
  const extraSchema = { ...porEmpleado, body: objeto(['hoy', 'minutos'], { hoy: { type: 'string', format: 'date' }, minutos: { type: 'integer', minimum: 30, maximum: 720 } }) }
  app.post('/api/extra/:no', { schema: extraSchema }, conEmpleado((u, req, reply) => {
    const { hoy, minutos } = req.body
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    const r = jornadaAbierta(u, hoy)
    if (!r) return reply.code(409).send({ error: sinJornada(u, hoy) })
    r.extraPlan = minutos
    return jornada(r)
  }))

  app.post('/api/notificaciones/:no/leidas', { schema: porEmpleado }, conEmpleado((u) => {
    notificaciones.filter((n) => n.for === u.no).forEach((n) => (n.read = true))
    return { ok: true }
  }))

  // Borrar el historial: todas las notificaciones propias. Los avisos automáticos no vuelven (cada uno se marca al crearse)
  app.delete('/api/notificaciones/:no', { schema: porEmpleado }, conEmpleado((u) => {
    const antes = notificaciones.length
    for (let i = notificaciones.length - 1; i >= 0; i--) if (notificaciones[i].for === u.no) notificaciones.splice(i, 1)
    return { borradas: antes - notificaciones.length }
  }))

  app.post('/api/notificaciones/:no/:id/leida', { schema: notificacionSchema }, async (req, reply) => {
    const n = notificaciones.find((x) => x.id === req.params.id && x.for === req.params.no)
    if (!n) return reply.code(404).send({ error: 'Notificación no encontrada.' })
    n.read = true
    return { ok: true }
  })

  // Equipo del encargado con sus actividades vigentes: alimenta Registrar, herencia, Monitoreo y Reportes
  app.get('/api/equipo/:no', { schema: conDesde }, conEmpleado((u, req, reply) => {
    if (!esEncargado(u)) return reply.code(403).send({ error: 'Solo los encargados ven a su equipo.' })
    const acts = delTurno(vigentes(), req.query.desde)
    const rate = conRateDe(req.query)
    return asignables(u)
      .sort((a, b) => RANGO[a.role] - RANGO[b.role] || a.name.localeCompare(b.name))
      .map(({ no, name, role, dept, shift, boss, ayudantes = [] }) => ({
        no, name, role, dept, shift, boss, ayudantes, ...rate(no),
        actividades: acts.filter((a) => a.to === no).sort((a, b) => b.id - a.id).map((a) => ({ ...a, byName: empleado(a.by)?.name, porRevisar: porRevisar(a) })),
      }))
  }))

  // Ayudantes de un líder (Full, Senior o gerente; o un Ing. Jr, desde el árbol): los elige quien lo tiene a su cargo. Técnicos e Ing. Jr de los
  // departamentos del líder; se manda la lista completa. Se avisa a quien entra
  const ayudantesSchema = {
    params: { type: 'object', properties: { lider: noEmpleado } },
    body: objeto(['por', 'ayudantes'], { por: noEmpleado, ayudantes: { type: 'array', maxItems: 30, uniqueItems: true, items: noEmpleado } }),
  }
  app.put('/api/lideres/:lider/ayudantes', { schema: ayudantesSchema }, async (req, reply) => {
    const { por, ayudantes } = req.body
    const lider = empleado(req.params.lider)
    if (!lider) return reply.code(404).send({ error: 'Ese líder no existe.' }) // también un Ing. Jr (sus ayudantes del árbol)
    if (!equipo(por).some((e) => e.no === lider.no)) return reply.code(403).send({ error: 'Ese líder no está a tu cargo.' })
    const depts = deptosDe(lider.no)
    if (!ayudantes.every((no) => { const a = empleado(no); return a && RANGO[a.role] === 3 && depts.includes(a.dept) })) {
      return reply.code(400).send({ error: 'Los ayudantes son técnicos o Ing. Jr de su departamento.' })
    }
    for (const no of ayudantes) if (!lider.ayudantes?.includes(no)) notificar({ for: no, kind: 'ayudante', who: lider.no })
    lider.ayudantes = ayudantes
    return ayudantesDe(lider).map(({ no, name, role, shift }) => ({ no, name, role, shift }))
  })

  // Asignar equipo (Ajustes): un encargado toma a alguien de su departamento que su puesto puede tener a su cargo
  // (lidera), o lo regresa a su propio encargado. Sin ciclos: nadie de quien él depende
  const miEquipoSchema = { body: objeto(['por', 'empleado', 'en'], { por: noEmpleado, empleado: noEmpleado, en: { type: 'boolean' } }) }
  app.post('/api/mi-equipo', { schema: miEquipoSchema }, async (req, reply) => {
    const { por, en } = req.body
    const yo = empleado(por)
    const u = empleado(req.body.empleado)
    if (!esEncargado(yo)) return reply.code(403).send({ error: 'Solo los encargados eligen su equipo.' })
    if (!u || u.no === por || esSA(u) || !deptosDe(por).includes(u.dept)) return reply.code(404).send({ error: 'Empleado no encontrado.' })
    if (!lidera(yo.role, u.role)) return reply.code(400).send({ error: 'Ese puesto no puede tenerlo a su cargo: un Full lleva técnicos e Ing. Jr; un Senior, además Full; un gerente, a todos.' })
    if (equipo(u.no).some((e) => e.no === por)) return reply.code(400).send({ error: 'No puede quedar debajo de alguien de su propio equipo.' })
    if (en === (u.boss === por)) return { no: u.no, boss: u.boss }
    if (!en && !yo.boss) return reply.code(400).send({ error: 'A quién pasa lo decides en Jerarquía.' })
    u.boss = en ? por : yo.boss
    notificar({ for: u.no, kind: 'jerarquia', who: por, nuevo: u.boss })
    return { no: u.no, boss: u.boss }
  })

  // Acceso a Ajustes del Full: lo pide, y su gerente (o un super administrador) lo da o lo quita
  app.post('/api/ajustes/solicitar', { schema: { body: objeto(['por'], { por: noEmpleado }) } }, async (req, reply) => {
    const u = empleado(req.body.por)
    if (u.role !== 'full' || u.ajustes) return reply.code(409).send({ error: 'Ya tienes acceso a Ajustes.' })
    u.ajustesPedido = true
    const gerente = departamentos.find((d) => d.clave === u.dept)?.gerente
    for (const no of new Set([gerente, ...usuarios.filter((x) => esSA(x) && x.activo !== false).map((x) => x.no)])) {
      if (no) notificar({ for: no, kind: 'acceso-ajustes', who: u.no })
    }
    return { ok: true }
  })
  const accesoSchema = { params: { type: 'object', properties: { empleado: noEmpleado } }, body: objeto(['por', 'permitir'], { por: noEmpleado, permitir: { type: 'boolean' } }) }
  app.post('/api/ajustes/acceso/:empleado', { schema: accesoSchema }, async (req, reply) => {
    const yo = empleado(req.body.por)
    const u = empleado(req.params.empleado)
    if (!u || u.role !== 'full') return reply.code(404).send({ error: 'Empleado no encontrado.' })
    if (!esSA(yo) && !(yo.role === 'gte' && deptosDe(yo.no).includes(u.dept))) return reply.code(403).send({ error: 'Solo su gerente o un super administrador da el acceso.' })
    u.ajustes = req.body.permitir
    delete u.ajustesPedido
    notificar({ for: u.no, kind: 'acceso-ajustes-respuesta', who: yo.no, permitido: u.ajustes })
    return { no: u.no, ajustes: u.ajustes }
  })

  // El super administrador elige un departamento para trabajar en él como gerente (o lo deja: vuelve a solo administrar)
  app.post('/api/admin/mi-departamento', { schema: { body: objeto(['por'], { por: noEmpleado, clave: { anyOf: [claveDepto, { type: 'null' }] } }) } }, async (req, reply) => {
    const yo = empleado(req.body.por)
    const { clave = null } = req.body
    if (clave && !departamentos.some((d) => d.clave === clave)) return reply.code(404).send({ error: 'Departamento no encontrado.' })
    if (usuarios.some((x) => x.boss === yo.no) && clave !== yo.dept) return reply.code(409).send({ error: 'Tiene gente a su cargo: muévela primero en Jerarquía.' })
    Object.assign(yo, clave ? { role: 'gte', dept: clave, boss: null } : { role: 'sa', dept: null, boss: null, area: 'Administración' })
    registrar(req, 'admin-usuario', { no: yo.no, por: yo.no, detalle: clave ? `trabaja en ${clave}` : 'fuera del departamento' })
    return sesion(yo)
  })

  // Árbol de jerarquía: el gerente mueve a alguien de su gente bajo otro encargado (Full, Senior o gerente que pueda
  // tenerlo a su cargo). Entre técnico e Ing. Jr no hay encargado: soltar uno sobre el otro lo deja como su ayudante.
  // Nunca debajo de su propia rama (ciclo). Se le avisa a quien se mueve
  const moverSchema = {
    params: { type: 'object', properties: { empleado: noEmpleado } },
    body: objeto(['por', 'a'], { por: noEmpleado, a: noEmpleado }),
  }
  app.patch('/api/jerarquia/:empleado', { schema: moverSchema }, async (req, reply) => {
    const { por, a } = req.body
    const yo = empleado(por)
    if (yo.role !== 'gte') return reply.code(403).send({ error: 'Solo un gerente reorganiza la jerarquía.' })
    const u = empleado(req.params.empleado)
    const suya = equipo(por)
    if (!u || !suya.some((e) => e.no === u.no)) return reply.code(403).send({ error: 'Esa persona no está a tu cargo.' })
    const destino = a === por ? yo : suya.find((e) => e.no === a)
    if (!destino || destino.no === u.no) return reply.code(400).send({ error: 'Elige a alguien de tu equipo.' })
    if (equipo(u.no).some((e) => e.no === destino.no)) return reply.code(400).send({ error: 'No puede quedar debajo de alguien de su propio equipo.' })
    if (RANGO[u.role] === 3 && RANGO[destino.role] === 3) {
      if (u.ayudantes?.includes(destino.no)) return reply.code(400).send({ error: 'Ya es su ayudante: no pueden ser ayudantes uno del otro.' })
      if (!destino.ayudantes?.includes(u.no)) destino.ayudantes = [...(destino.ayudantes ?? []), u.no]
      notificar({ for: u.no, kind: 'ayudante', who: destino.no })
      return { no: u.no, ayudanteDe: destino.no }
    }
    if (!lidera(destino.role, u.role)) return reply.code(400).send({ error: 'Ese puesto no puede tenerlo a su cargo: un Full lleva técnicos e Ing. Jr; un Senior, además Full; un gerente, a todos.' })
    if (u.boss === destino.no) return { no: u.no, boss: u.boss }
    u.boss = destino.no
    // Pasa al departamento de su encargado (un gerente puede dirigir varios: se queda en el suyo si es de él)
    if (!(destino.role === 'gte' && deptosDe(destino.no).includes(u.dept))) u.dept = destino.dept
    notificar({ for: u.no, kind: 'jerarquia', who: por, nuevo: destino.no })
    return { no: u.no, boss: u.boss }
  })

  app.post('/api/actividades', { schema: registrarSchema }, async (req, reply) => {
    const { por, para, fecha, turno, puntos, comentario = '', prioridad, cierre, criticidad = 'normal', recurrencia: periodo } = req.body
    const encargado = empleado(por)
    if (!encargado || !esEncargado(encargado)) {
      return reply.code(403).send({ error: 'Solo los encargados registran actividades.' })
    }
    if (!asignables(encargado).some((e) => e.no === para)) {
      return reply.code(403).send({ error: 'Ese empleado no está a tu cargo.' })
    }
    // Una urgente es para el turno en curso o el siguiente: se cierra dentro de las próximas 24 h
    const espera = Date.parse(cierre) - Date.now()
    if (prioridad === 'urgente' && !(espera > 0 && espera <= DIA)) {
      return reply.code(400).send({ error: 'Una urgente es para el turno en curso o el siguiente: revisa la fecha y el turno.' })
    }
    const at = ahora()
    const nuevas = puntos.map((p) => {
      const a = {
        id: siguienteId(actividades), to: para, by: por, date: fecha, shift: turno, at,
        text: p.texto.trim(), pct: 0, status: 'pending', mgr: comentario.trim(), note: '',
        ...(prioridad === 'urgente' ? { prioridad, cierreTurno: cierre } : { criticidad, ...conRecurrencia(periodo, fecha) }),
      }
      actividades.push(a)
      return a
    })
    if (para !== por) notificar({ for: para, kind: 'assigned', who: por, count: nuevas.length }) // el gerente se asigna a sí mismo
    return reply.code(201).send(nuevas)
  })

  // El técnico / Ing. Jr agrega una tarea suya: se toman sus datos tal cual (él mismo, su turno, la fecha de hoy)
  app.post('/api/actividades/propia', { schema: propiaSchema }, async (req, reply) => {
    const { por, textos, prioridad, hoy, cierre, criticidad = 'normal', recurrencia: periodo } = req.body
    const u = empleado(por)
    if (!u || esEncargado(u)) return reply.code(403).send({ error: 'Solo técnicos e Ing. Jr agregan tareas propias.' })
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    // La urgente se cierra al terminar el turno: debe llegar el cierre y estar dentro de las próximas 24 h
    const espera = Date.parse(cierre) - Date.now()
    if (prioridad === 'urgente' && !(espera > 0 && espera <= DIA)) {
      return reply.code(400).send({ error: 'No se pudo calcular el fin de tu turno.' })
    }
    const at = ahora()
    const nuevas = textos.map((texto) => {
      const a = {
        id: siguienteId(actividades), to: u.no, by: u.no, date: hoy, shift: u.shift, at, text: texto.trim(),
        pct: 0, status: 'pending', mgr: '', note: '',
        propia: true, prioridad, ...(prioridad === 'urgente' ? { cierreTurno: cierre } : { criticidad, ...conRecurrencia(periodo, hoy) }),
      }
      actividades.push(a)
      return a
    })
    if (u.boss) notificar({ for: u.boss, kind: 'propia', who: u.no, ref: nuevas[0].id, count: nuevas.length })
    return reply.code(201).send(nuevas)
  })

  app.get('/api/actividades/:no', { schema: porEmpleado }, conEmpleado((u) =>
    vigentes()
      .filter((a) => a.to === u.no)
      // Primero las urgentes abiertas, las realizadas al final; luego por criticidad y la más nueva primero
      .sort((a, b) => urgenteAbierta(b) - urgenteAbierta(a) || (a.status === 'done') - (b.status === 'done') ||
        PESO_CRITICIDAD[b.criticidad ?? 'normal'] - PESO_CRITICIDAD[a.criticidad ?? 'normal'] || b.id - a.id)
      .map((a) => ({ ...a, byName: empleado(a.by)?.name })),
  ))

  app.patch('/api/actividades/:id', { schema: actualizarSchema }, async (req, reply) => {
    const a = actividades.find((x) => x.id === req.params.id)
    if (!a) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    const { por, estado, nota = a.note } = req.body
    // Quien la tiene asignada, o su encargado desde el Kanban (se le avisa al empleado)
    const desdeEncargado = a.to !== por && delEquipo(por, a)
    if (a.to !== por && !desdeEncargado) return reply.code(403).send({ error: 'Solo quien tiene asignada la actividad o su encargado pueden actualizarla.' })
    if (a.handedTo) return reply.code(409).send({ error: 'Esta actividad ya fue heredada a otro turno.' })
    if (a.cerrada) return reply.code(409).send({ error: 'Esta tarea urgente se cerró al terminar el turno.' })

    // El técnico / Ing. Jr cambia el estado de una actividad hasta 5 veces seguidas; luego espera 10 min. En memoria:
    // un reinicio lo reinicia, y para esto basta
    if (estado !== a.status && !esEncargado(empleado(por))) {
      const clave = `estado|${a.id}`
      limpiarVencidos(cambiosEstado)
      const c = cambiosEstado.get(clave) ?? { n: 0, vence: 0 }
      if (c.n >= 5) {
        const min = Math.ceil((c.vence - Date.now()) / 60_000)
        return reply.code(429).send({ error: 'Ya cambiaste el estado de esta actividad 5 veces. Espera {min} min para volver a cambiarlo.', min })
      }
      cambiosEstado.set(clave, { n: c.n + 1, vence: Date.now() + 10 * 60_000 })
    }
    const cambioEstado = estado !== a.status
    const cambioNota = nota.trim() !== a.note
    // doneAt: cuándo quedó realizada; se conserva si ya lo estaba y se borra si se reabre
    Object.assign(a, {
      // pct se deriva del estado (lo leen reportes y datos viejos): Realizada = 100, lo demás 0
      status: estado, pct: estado === 'done' ? 100 : 0, note: nota.trim(),
      doneAt: estado !== 'done' ? undefined : a.status === 'done' ? a.doneAt : ahora(),
    })
    // El encargado se entera del cambio de estado y del comentario por separado, como en el mockup
    if (cambioEstado) notificar({ for: desdeEncargado ? a.to : responsable(a), kind: estado, who: por, ref: a.id })
    if (cambioNota) notificar({ for: responsable(a), kind: 'comment', who: por, ref: a.id })
    return { ...a, byName: empleado(a.by)?.name }
  })

  // ── Tablero ──────────────────────────────────────────────────────────────────────────────────────────────
  // El encargado mueve las actividades de su equipo entre columnas de criticidad (o a Urgente), las fija arriba
  // o las elimina. Las columnas son la criticidad: moverla es cambiarla
  const delEquipo = (por, a) => { const yo = empleado(por); return yo && esEncargado(yo) && asignables(yo).some((e) => e.no === a.to) }
  const tableroSchema = {
    params: heredarSchema.params,
    body: objeto(['por'], { por: noEmpleado, columna: { enum: ['nueva', 'simple', 'normal', 'alta', 'critica', 'urgente'] }, fijada: { type: 'boolean' }, cierre: { type: 'string', format: 'date-time' } }),
  }
  // Cambia la columna (la criticidad, o Urgente). Devuelve [código, error] si no se puede
  function aColumna(a, columna, cierre, por) {
    if (a.cerrada) return [409, 'Esta tarea urgente se cerró al terminar el turno.']
    if (columna === 'urgente') {
      // Igual que al asignar una urgente: se cierra al terminar su turno, dentro de las próximas 24 h
      const espera = Date.parse(cierre) - Date.now()
      if (a.status === 'done') return [409, 'Una actividad realizada no se marca como urgente.']
      if (!(espera > 0 && espera <= DIA)) return [400, 'Una urgente es para el turno en curso o el siguiente: revisa la fecha y el turno.']
      if (a.prioridad !== 'urgente' && a.to !== por) notificar({ for: a.to, kind: 'urgente', who: por, ref: a.id })
      Object.assign(a, { prioridad: 'urgente', cierreTurno: cierre })
      delete a.criticidad
      // Una urgente es para un solo turno: deja de repetirse (su copia nacería sin cierre)
      delete a.recurrencia
      delete a.diaMes
    } else {
      delete a.prioridad
      delete a.cierreTurno
      a.criticidad = columna
    }
    delete a.solicitud // el encargado ya decidió dónde va
  }
  app.patch('/api/actividades/:id/tablero', { schema: tableroSchema }, async (req, reply) => {
    const a = vigentes().find((x) => x.id === req.params.id)
    if (!a) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    const { por, columna, fijada, cierre } = req.body
    // El técnico / Ing. Jr no mueve sus tarjetas: pide el cambio y lo valida su encargado
    if (a.to === por && !delEquipo(por, a)) {
      if (!columna || fijada !== undefined) return reply.code(403).send({ error: 'Solo tu encargado fija o elimina actividades.' })
      if (a.cerrada) return reply.code(409).send({ error: 'Esta tarea urgente se cerró al terminar el turno.' })
      a.solicitud = { columna, ...(columna === 'urgente' && { cierre }), at: ahora() }
      notificar({ for: responsable(a), kind: 'solicitud', who: por, ref: a.id, columna })
      return reply.code(202).send(a)
    }
    if (!delEquipo(por, a)) return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    if (columna) {
      const fallo = aColumna(a, columna, cierre, por)
      if (fallo) return reply.code(fallo[0]).send({ error: fallo[1] })
    }
    if (fijada !== undefined) a.fijada = fijada
    return a
  })
  // El encargado aprueba (se mueve a donde se pidió) o rechaza la solicitud; se avisa a quien la pidió
  app.post('/api/actividades/:id/solicitud', { schema: { params: heredarSchema.params, body: objeto(['por', 'aprobar'], { por: noEmpleado, aprobar: { type: 'boolean' } }) } }, async (req, reply) => {
    const a = vigentes().find((x) => x.id === req.params.id)
    const { por, aprobar } = req.body
    if (!a?.solicitud) return reply.code(404).send({ error: 'Esa solicitud ya no está pendiente.' })
    if (!delEquipo(por, a)) return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    const { columna, cierre } = a.solicitud
    if (aprobar) {
      const fallo = aColumna(a, columna, cierre, por)
      if (fallo) return reply.code(fallo[0]).send({ error: fallo[1] })
    } else delete a.solicitud
    notificar({ for: a.to, kind: aprobar ? 'solicitud-ok' : 'solicitud-no', who: por, ref: a.id, columna })
    return a
  })
  // Borrar pide el motivo: se le avisa al empleado con el texto de la actividad (ya no existe para abrirla)
  const borrarSchema = { params: heredarSchema.params, body: objeto(['por', 'motivo'], { por: noEmpleado, motivo: { type: 'string', minLength: 3, maxLength: 300, pattern: '\\S' } }) }
  app.delete('/api/actividades/:id', { schema: borrarSchema }, async (req, reply) => {
    const { por, motivo } = req.body
    const i = actividades.findIndex((x) => x.id === req.params.id && !x.handedTo)
    if (i < 0) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    const a = actividades[i]
    if (!delEquipo(por, a)) return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    if (a.herencia) return reply.code(409).send({ error: 'Tiene una herencia esperando validación.' })
    // Se borra; las herencias ya resueltas la conservan en su historial por la original, no por esta
    actividades.splice(i, 1)
    if (a.to !== por) notificar({ for: a.to, kind: 'eliminada', who: por, texto: a.text, motivo: motivo.trim() })
    return { ok: true }
  })

  // Editar: el encargado cambia texto, comentario, fecha, turno y recurrencia de las de su equipo; el técnico /
  // Ing. Jr, texto, fecha y recurrencia de las que agregó él. Se avisa al otro
  app.patch('/api/actividades/:id/editar', { schema: editarSchema }, async (req, reply) => {
    const a = vigentes().find((x) => x.id === req.params.id)
    if (!a) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    const { por, texto, comentario, fecha, turno, recurrencia: periodo } = req.body
    const encargado = delEquipo(por, a)
    if (!encargado && !(a.propia && a.to === por)) return reply.code(403).send({ error: 'Solo tu encargado edita esta actividad.' })
    if (!encargado && (comentario !== undefined || turno !== undefined)) return reply.code(403).send({ error: 'El comentario y el turno los cambia tu encargado.' })
    if (a.cerrada) return reply.code(409).send({ error: 'Esta tarea urgente se cerró al terminar el turno.' })
    if (periodo && periodo !== 'no' && a.prioridad === 'urgente') return reply.code(400).send({ error: 'Una urgente no se repite: es para un solo turno.' })
    if (texto !== undefined) a.text = texto.trim()
    if (comentario !== undefined) a.mgr = comentario.trim()
    if (fecha) a.date = fecha
    if (turno) a.shift = turno
    if (periodo) {
      delete a.recurrencia
      delete a.diaMes
      if (periodo !== 'no') Object.assign(a, conRecurrencia(periodo, a.date))
    } else if (fecha && a.recurrencia === 'mensual') a.diaMes = Number(fecha.slice(8))
    const otro = encargado ? a.to : responsable(a)
    if (otro && otro !== por) notificar({ for: otro, kind: 'editada', who: por, ref: a.id })
    return a
  })

  // ── Tareas guardadas ─────────────────────────────────────────────────────────────────────────────────────
  // Plantillas personales: cada quien guarda las que repite (texto, criticidad, comentario y recurrencia) y
  // las usa al crear en el Tablero. Mismo texto = se actualiza la que ya estaba
  const MAX_GUARDADAS = 100
  app.get('/api/guardadas/:no', { schema: porEmpleado }, conEmpleado((u) =>
    guardadas.filter((g) => g.no === u.no)
      .sort((x, y) => PESO_CRITICIDAD[y.criticidad] - PESO_CRITICIDAD[x.criticidad] || x.texto.localeCompare(y.texto))))
  app.post('/api/guardadas', { schema: guardadaSchema }, async (req, reply) => {
    const { por, texto, criticidad, comentario = '', recurrencia: periodo } = req.body
    const datos = { texto: texto.trim(), criticidad, comentario: comentario.trim(), ...(periodo && { recurrencia: periodo }) }
    const igual = guardadas.find((g) => g.no === por && g.texto.toLowerCase() === datos.texto.toLowerCase())
    if (igual) {
      delete igual.recurrencia
      return Object.assign(igual, datos)
    }
    if (guardadas.filter((g) => g.no === por).length >= MAX_GUARDADAS) return reply.code(409).send({ error: 'Tienes 100 tareas guardadas: elimina alguna para guardar otra.' })
    const g = { id: siguienteId(guardadas), no: por, ...datos, at: ahora() }
    guardadas.push(g)
    return reply.code(201).send(g)
  })
  app.delete('/api/guardadas/:id', { schema: { params: heredarSchema.params, body: objeto(['por'], { por: noEmpleado }) } }, async (req, reply) => {
    const i = guardadas.findIndex((g) => g.id === req.params.id && g.no === req.body.por)
    if (i < 0) return reply.code(404).send({ error: 'Tarea guardada no encontrada.' })
    guardadas.splice(i, 1)
    return { ok: true }
  })

  // ── Herencia ─────────────────────────────────────────────────────────────────────────────────────────────
  // Un encargado (Ing. Full o superior) propone heredar una actividad pendiente o incompleta de su equipo, con
  // motivo, a alguien de cualquier departamento. La valida el encargado directo de quien la recibe: acepta,
  // rechaza o redirige a alguien de su equipo. Si quien propone ya es ese encargado, entra directo.
  // Límites por día (fecha local de quien actúa): 2 herencias por turno y 2 a otro departamento a quien propone,
  // 2 redirecciones a quien valida. La crítica pasa directo al siguiente turno una vez al día, sin límite.
  const LIMITE = 2
  const NIVEL = { tec: 'ejecutor', jr: 'ejecutor', full: 'lider', sr: 'lider', gte: 'lider' }
  // Verificación de quien recibe: cada condición es un sí/no y todas deben cumplirse
  const condiciones = (a, r) => ({
    puesto: NIVEL[r.role] === NIVEL[empleado(a.to).role], // técnico ↔ Ing. Jr, Ing. Full ↔ Senior
    turno: r.no === a.to || r.shift === SIGUIENTE_TURNO[a.shift], // el mismo empleado (día siguiente) u otro del turno siguiente
    // cuenta activa y del mismo "mundo": una actividad real nunca pasa al departamento Pruebas (cuentas de prueba), ni al revés
    cuenta: r.activo !== false && (!esSA(r) || !!r.dept) && (r.dept === 'pruebas') === (empleado(a.to).dept === 'pruebas'),
  })
  const puedeRecibir = (a, r) => Object.values(condiciones(a, r)).every(Boolean)
  const validadorDe = (r) => r.boss ?? r.no
  const cuenta = (filtro) => herencias.filter((h) => h.estado !== 'rechazada' && h.estado !== 'anulada' && filtro(h)).length
  const heredable = (a) => a.prioridad !== 'urgente' && !a.handedTo && (a.status === 'pending' || a.status === 'incomplete')

  // La actividad pasa a quien recibe. Mismo empleado: día siguiente, mismo turno. Otro: siguiente turno (tras el C
  // viene el A del día siguiente). Se cuenta desde hoy si es de días anteriores, para no crearla en el pasado
  const traspasar = (a, para, por, hoy) => {
    const mismo = para === a.to
    const base = a.date > hoy ? a.date : hoy
    const nueva = {
      ...a, id: siguienteId(actividades), to: para, by: por, at: ahora(), status: 'pending', note: '', inh: true,
      date: mismo || a.shift === 'C' || a.shift === 'D' ? diaSiguiente(base) : base,
      shift: mismo ? a.shift : SIGUIENTE_TURNO[a.shift],
      ...(a.criticidad === 'critica' && { pasadaEl: hoy }),
    }
    delete nueva.herencia
    // La recurrencia se queda con su dueño: la heredada es una sola vez
    delete nueva.recurrencia
    delete nueva.diaMes
    actividades.push(nueva)
    a.handedTo = para
    delete a.herencia
    notificar({ for: para, kind: 'inherited', who: por, ref: nueva.id })
    return nueva
  }
  const vistaHerencia = (h) => {
    const a = actividades.find((x) => x.id === h.act)
    const nombre = (no) => empleado(no)?.name
    const persona = (no) => { const e = empleado(no); return e && { no, name: e.name, role: e.role, dept: e.dept, shift: e.shift } }
    return {
      ...h, de: persona(a.to), porName: nombre(h.por), validaName: nombre(h.valida),
      paraPersona: persona(h.para), redirigidaName: nombre(h.redirigidaA),
      actividad: { id: a.id, text: a.text, date: a.date, shift: a.shift, pct: a.pct, status: a.status, criticidad: a.criticidad ?? 'normal' },
    }
  }

  // Quiénes pueden recibir esta actividad (cualquier departamento), y quién validaría
  app.get('/api/actividades/:id/receptores', { schema: { params: heredarSchema.params } }, async (req, reply) => {
    const a = actividades.find((x) => x.id === req.params.id)
    const yo = empleado(req.sesion.no)
    if (!a || !esEncargado(yo) || !asignables(yo).some((e) => e.no === a.to)) {
      return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    }
    return usuarios.filter((r) => puedeRecibir(a, r))
      .sort((x, y) => (x.no !== a.to) - (y.no !== a.to) || (x.dept !== yo.dept) - (y.dept !== yo.dept) || x.name.localeCompare(y.name))
      .map((r) => ({
        no: r.no, name: r.name, role: r.role, dept: r.dept, shift: r.shift, mismo: r.no === a.to,
        // null: entra directo (crítica, o quien propone ya es su encargado)
        valida: a.criticidad === 'critica' || validadorDe(r) === yo.no ? null : empleado(validadorDe(r))?.name,
      }))
  })

  // ── Conversación, historial y revisión de urgentes ─────────────────────────────────────────────────────────
  // La conversación de una actividad: la ven y escriben quien la tiene, quien la asignó y sus encargados
  const actividadSchema = { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } }
  // ── Adjuntos: imágenes (JPG, PNG, WebP) y PDF, hasta 2 MB y 3 por mensaje, como data URL ─────────────────────
  const LIMITE_CUERPO = 10 * 1024 * 1024
  const porId = { params: { type: 'object', properties: { id: { type: 'integer', minimum: 1 } } } }
  const adjuntosSchema = {
    type: 'array', maxItems: 3,
    items: objeto(['nombre', 'datos'], {
      nombre: { type: 'string', minLength: 1, maxLength: 120 },
      // 2 MB en base64 son unos 2.8 millones de caracteres
      datos: { type: 'string', maxLength: 2_800_000, pattern: '^data:(image/(jpeg|png|webp)|application/pdf);base64,[A-Za-z0-9+/=]+$' },
    }),
  }
  const guardarAdjuntos = (por, lista = [], de) => lista.map(({ nombre, datos }) => {
    const x = { id: siguienteId(adjuntos), por, at: ahora(), nombre: nombre.trim(), tipo: datos.slice(5, datos.indexOf(';')), datos, de }
    adjuntos.push(x)
    return { id: x.id, nombre: x.nombre, tipo: x.tipo }
  })
  // Se sirve a quien puede ver la actividad o el feedback al que pertenece
  app.get('/api/adjuntos/:id', { schema: porId }, async (req, reply) => {
    const x = adjuntos.find((a) => a.id === req.params.id)
    const yo = empleado(req.sesion.no)
    const a = x?.de?.actividad && actividades.find((v) => v.id === x.de.actividad)
    const f = x?.de?.feedback && feedback.find((v) => v.id === x.de.feedback)
    if (!x || !((a && puedeVer(yo.no, a)) || (f && (f.por === yo.no || esSA(yo))))) return reply.code(404).send({ error: 'Archivo no encontrado.' })
    reply.header('cache-control', 'private, max-age=86400').header('content-disposition', `inline; filename="${encodeURIComponent(x.nombre)}"`)
    return reply.type(x.tipo).send(Buffer.from(x.datos.slice(x.datos.indexOf(',') + 1), 'base64'))
  })

  // ── Feedback: cualquiera escribe a los administradores; ellos responden y cambian el estado ──────────────────
  const ESTADOS_FEEDBACK = ['abierto', 'pendiente', 'proceso', 'cerrado']
  const vistaFeedback = (f) => ({ ...f, name: empleado(f.por)?.name ?? '—', mensajes: (f.mensajes ?? []).map((m) => ({ ...m, name: empleado(m.por)?.name ?? '—' })) })
  app.get('/api/feedback/:no', { schema: porEmpleado }, conEmpleado((u) =>
    feedback.filter((f) => esSA(u) || f.por === u.no).toSorted((a, b) => b.at.localeCompare(a.at)).map(vistaFeedback)))
  const feedbackSchema = { body: objeto(['por', 'texto'], { por: noEmpleado, texto: { type: 'string', minLength: 3, maxLength: 2000, pattern: '\\S' }, adjuntos: adjuntosSchema }) }
  const avisarSA = (n) => usuarios.filter((x) => esSA(x) && x.activo !== false && x.no !== n.who).forEach((x) => notificar({ for: x.no, ...n }))
  app.post('/api/feedback', { schema: feedbackSchema, bodyLimit: LIMITE_CUERPO }, async (req, reply) => {
    const { por, texto } = req.body
    const f = { id: siguienteId(feedback), por, at: ahora(), texto: texto.trim(), estado: 'abierto', mensajes: [] }
    f.adjuntos = guardarAdjuntos(por, req.body.adjuntos, { feedback: f.id })
    feedback.push(f)
    avisarSA({ kind: 'feedback', who: por, ref: f.id })
    return reply.code(201).send(vistaFeedback(f))
  })
  const delFeedback = (req, reply) => {
    const f = feedback.find((x) => x.id === req.params.id)
    const yo = empleado(req.body.por)
    if (!f || !(f.por === yo.no || esSA(yo))) { reply.code(404).send({ error: 'Comentario no encontrado.' }); return null }
    return f
  }
  const mensajeFeedbackSchema = { ...porId, body: objeto(['por', 'texto'], { por: noEmpleado, texto: { type: 'string', maxLength: 2000 }, adjuntos: adjuntosSchema }) }
  app.post('/api/feedback/:id/mensajes', { schema: mensajeFeedbackSchema, bodyLimit: LIMITE_CUERPO }, async (req, reply) => {
    const f = delFeedback(req, reply)
    if (!f) return
    const { por, texto } = req.body
    if (!texto.trim() && !req.body.adjuntos?.length) return reply.code(400).send({ error: 'Escribe un comentario o adjunta un archivo.' })
    if (f.estado === 'cerrado' && !esSA(empleado(por))) return reply.code(409).send({ error: 'Este comentario ya está cerrado.' })
    const ids = guardarAdjuntos(por, req.body.adjuntos, { feedback: f.id })
    f.mensajes = [...(f.mensajes ?? []), { por, at: ahora(), texto: texto.trim(), ...(ids.length && { adjuntos: ids }) }]
    if (esSA(empleado(por))) {
      if (f.estado === 'abierto') f.estado = 'proceso' // al responder, ya está en proceso
      if (f.por !== por) notificar({ for: f.por, kind: 'feedback-respuesta', who: por, ref: f.id })
    } else avisarSA({ kind: 'feedback', who: por, ref: f.id })
    return vistaFeedback(f)
  })
  const estadoFeedbackSchema = { ...porId, body: objeto(['por', 'estado'], { por: noEmpleado, estado: { enum: ESTADOS_FEEDBACK } }) }
  app.patch('/api/feedback/:id', { schema: estadoFeedbackSchema }, async (req, reply) => {
    if (!esSA(empleado(req.body.por))) return reply.code(403).send({ error: 'Solo un super administrador cambia el estado.' })
    const f = delFeedback(req, reply)
    if (!f) return
    f.estado = req.body.estado
    if (f.por !== req.body.por) notificar({ for: f.por, kind: 'feedback-estado', who: req.body.por, ref: f.id, estado: f.estado })
    return vistaFeedback(f)
  })

  const puedeVer = (por, a) => a.to === por || a.by === por || delEquipo(por, a)
  const vistaComentarios = (a) => (a.comentarios ?? []).map((c) => ({ ...c, name: empleado(c.por)?.name ?? '—' }))
  app.get('/api/actividades/:id/comentarios', { schema: actividadSchema }, async (req, reply) => {
    const a = actividades.find((x) => x.id === req.params.id)
    if (!a || !puedeVer(req.sesion.no, a)) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    return vistaComentarios(a)
  })
  const comentarioSchema = { ...actividadSchema, body: objeto(['por', 'texto'], { por: noEmpleado, texto: { type: 'string', maxLength: 1000 }, adjuntos: adjuntosSchema }) }
  app.post('/api/actividades/:id/comentarios', { schema: comentarioSchema, bodyLimit: LIMITE_CUERPO }, async (req, reply) => {
    const { por, texto } = req.body
    const a = actividades.find((x) => x.id === req.params.id)
    if (!a || !puedeVer(por, a)) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    if (!texto.trim() && !req.body.adjuntos?.length) return reply.code(400).send({ error: 'Escribe un comentario o adjunta un archivo.' })
    const ids = guardarAdjuntos(por, req.body.adjuntos, { actividad: a.id })
    a.comentarios = [...(a.comentarios ?? []), { por, at: ahora(), texto: texto.trim(), ...(ids.length && { adjuntos: ids }) }]
    // Se avisa a quien la tiene y a su responsable, menos a quien escribe
    for (const no of new Set([a.to, responsable(a)])) if (no && no !== por) notificar({ for: no, kind: 'comment', who: por, ref: a.id })
    return vistaComentarios(a)
  })

  // Historial del equipo: lo realizado, las urgentes cerradas, lo heredado y lo eliminado en una revisión
  const historialSchema = { ...porEmpleado, querystring: objeto([], { desde: { type: 'string', format: 'date' }, hasta: { type: 'string', format: 'date' } }) }
  app.get('/api/historial/:no', { schema: historialSchema }, conEmpleado((u, req, reply) => {
    if (!esEncargado(u)) return reply.code(403).send({ error: 'Solo los encargados ven el historial de su equipo.' })
    const { desde = '0000-01-01', hasta = '9999-12-31' } = req.query
    const alcance = new Set([u.no, ...gente(u).map((e) => e.no)])
    return actividades
      .filter((a) => alcance.has(a.to) && a.date >= desde && a.date <= hasta && (a.status === 'done' || a.cerrada || a.handedTo || a.eliminada))
      .sort((x, y) => (y.doneAt ?? y.at).localeCompare(x.doneAt ?? x.at))
      .slice(0, 500)
      .map((a) => ({ ...a, persona: empleado(a.to)?.name, byName: empleado(a.by)?.name, heredadaA: a.handedTo && empleado(a.handedTo)?.name }))
  }))

  // Una urgente que se cerró incompleta queda por revisar: su encargado la reabre (con motivo y nuevo cierre, dentro
  // de las próximas 24 h), la deja incompleta y cerrada, o la elimina (con motivo; sigue en el historial)
  const porRevisar = (a) => a.prioridad === 'urgente' && a.cerrada && a.status === 'incomplete' && !a.eliminada && a.revisada !== a.cierreTurno
  const revisionSchema = {
    ...actividadSchema,
    body: objeto(['por', 'accion', 'motivo'], {
      por: noEmpleado, accion: { enum: ['reabrir', 'cerrar', 'eliminar'] },
      motivo: { type: 'string', minLength: 3, maxLength: 300, pattern: '\\S' }, cierre: { type: 'string', format: 'date-time' },
    }),
  }
  app.post('/api/actividades/:id/revision', { schema: revisionSchema }, async (req, reply) => {
    const { por, accion, cierre } = req.body
    const motivo = req.body.motivo.trim()
    const a = actividades.find((x) => x.id === req.params.id)
    if (!a || !delEquipo(por, a)) return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    if (!porRevisar(a)) return reply.code(409).send({ error: 'Esa actividad no está por revisar.' })
    const espera = Date.parse(cierre) - Date.now()
    if (accion === 'reabrir' && !(espera > 0 && espera <= DIA)) return reply.code(400).send({ error: 'Una urgente es para el turno en curso o el siguiente: revisa la fecha y el turno.' })
    a.revisiones = [...(a.revisiones ?? []), { accion, motivo, por, at: ahora() }]
    if (accion === 'reabrir') {
      Object.assign(a, { cerrada: false, status: 'pending', pct: 0, cierreTurno: cierre })
      notificar({ for: a.to, kind: 'urgente-reabierta', who: por, ref: a.id, motivo })
    } else if (accion === 'eliminar') {
      a.eliminada = { por, motivo, at: ahora() }
      if (a.to !== por) notificar({ for: a.to, kind: 'eliminada', who: por, texto: a.text, motivo })
    } else {
      a.revisada = a.cierreTurno
    }
    return { ...a, byName: empleado(a.by)?.name, porRevisar: porRevisar(a) }
  })

  app.post('/api/actividades/:id/heredar', { schema: heredarSchema }, async (req, reply) => {
    const a = actividades.find((x) => x.id === req.params.id)
    if (!a) return reply.code(404).send({ error: 'Actividad no encontrada.' })
    const { por, para, hoy, motivo } = req.body
    const yo = empleado(por)
    if (!yo || !esEncargado(yo) || !asignables(yo).some((e) => e.no === a.to)) {
      return reply.code(403).send({ error: 'Esa actividad no es de tu equipo.' })
    }
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    if (a.prioridad === 'urgente') return reply.code(409).send({ error: 'Las tareas urgentes no se heredan.' })
    if (!heredable(a)) return reply.code(409).send({ error: 'Solo se heredan actividades pendientes o incompletas, una sola vez.' })
    if (a.herencia) return reply.code(409).send({ error: 'Esa actividad ya espera validación.' })
    const r = empleado(para)
    if (!r) return reply.code(404).send({ error: 'Empleado no encontrado.' })
    const ok = condiciones(a, r)
    if (!ok.cuenta) return reply.code(404).send({ error: 'Empleado no encontrado.' })
    if (!ok.puesto) return reply.code(400).send({ error: 'Solo se hereda entre puestos del mismo nivel: técnico e Ing. Jr, o Ing. Full y Senior.' })
    if (!ok.turno) return reply.code(400).send({ error: 'Quien recibe debe ser del turno siguiente (o el mismo empleado, al día siguiente).' })

    const critica = a.criticidad === 'critica'
    const cruzada = r.dept !== empleado(a.to).dept
    if (critica && a.pasadaEl === hoy) return reply.code(409).send({ error: 'Una actividad crítica pasa de turno una sola vez al día.' })
    if (!critica) {
      if (cuenta((h) => h.por === por && h.hoy === hoy && h.turno === a.shift && !h.critica) >= LIMITE) {
        return reply.code(409).send({ error: 'Ya heredaste 2 actividades de ese turno hoy.' })
      }
      if (cruzada && cuenta((h) => h.por === por && h.hoy === hoy && h.cruzada && !h.critica) >= LIMITE) {
        return reply.code(409).send({ error: 'Ya heredaste 2 actividades a otro departamento hoy.' })
      }
    }
    const valida = validadorDe(r)
    const directa = critica || valida === por
    const h = {
      id: siguienteId(herencias), act: a.id, por, para, motivo: motivo.trim(), hoy, turno: a.shift, cruzada, critica, valida,
      estado: directa ? 'aceptada' : 'pendiente', at: ahora(),
    }
    herencias.push(h)
    let creada
    if (directa) h.nueva = (creada = traspasar(a, para, por, hoy)).id
    else {
      a.herencia = h.id
      notificar({ for: valida, kind: 'herencia-pendiente', who: por, ref: a.id })
    }
    // creada: la actividad que ya recibió (fecha y turno), si entró directo
    return reply.code(201).send({ ...vistaHerencia(h), creada })
  })

  // Lo que el encargado tiene por validar, lo que propuso y cuánto le queda hoy de cada límite
  app.get('/api/herencias/:no', { schema: { ...porEmpleado, querystring: objeto(['hoy'], { hoy: { type: 'string', format: 'date' } }) } },
    conEmpleado((u, req, reply) => {
      if (!esEncargado(u)) return reply.code(403).send({ error: 'Solo los encargados heredan actividades.' })
      const { hoy } = req.query
      const equipoDe = [u, ...gente(u)]
      return {
        limite: LIMITE,
        usadas: {
          turnos: Object.fromEntries(['A', 'B', 'C', 'D'].map((t) => [t, cuenta((h) => h.por === u.no && h.hoy === hoy && h.turno === t && !h.critica)])),
          cruzadas: cuenta((h) => h.por === u.no && h.hoy === hoy && h.cruzada && !h.critica),
          redirecciones: herencias.filter((h) => h.resueltaPor === u.no && h.resueltaHoy === hoy && h.estado === 'redirigida').length,
        },
        porValidar: herencias.filter((h) => h.valida === u.no && h.estado === 'pendiente').map((h) => {
          const a = actividades.find((x) => x.id === h.act)
          // A quién más de su equipo se puede redirigir
          const opciones = equipoDe.filter((e) => e.no !== h.para && puedeRecibir(a, e))
            .map(({ no, name, role, shift }) => ({ no, name, role, shift }))
          return { ...vistaHerencia(h), opciones }
        }),
        enviadas: herencias.filter((h) => h.por === u.no && actividades.some((a) => a.id === h.act)).slice(-20).reverse().map(vistaHerencia),
      }
    }))

  app.post('/api/herencias/:id/responder', { schema: responderSchema }, async (req, reply) => {
    const h = herencias.find((x) => x.id === req.params.id)
    if (!h) return reply.code(404).send({ error: 'Herencia no encontrada.' })
    const { por, accion, comentario: nota = '', para, hoy } = req.body
    if (h.valida !== por) return reply.code(403).send({ error: 'Solo valida el encargado de quien la recibe.' })
    if (h.estado !== 'pendiente') return reply.code(409).send({ error: 'Esa herencia ya se resolvió.' })
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    if (accion !== 'aceptar' && !nota.trim()) return reply.code(400).send({ error: 'Escribe el motivo.' })
    const a = actividades.find((x) => x.id === h.act)
    const resolver = (estado) => {
      Object.assign(h, { estado, respuesta: nota.trim(), resueltaPor: por, resueltaHoy: hoy, resueltaAt: ahora() })
      delete a.herencia
      notificar({ for: h.por, kind: `herencia-${estado}`, who: por, ref: a.id })
    }
    if (accion === 'rechazar') {
      resolver('rechazada')
      return vistaHerencia(h)
    }
    // Mientras esperaba, el ejecutor pudo terminarla
    if (!heredable(a)) {
      resolver('anulada')
      return reply.code(409).send({ error: 'La actividad ya no está pendiente: se anuló la herencia.' })
    }
    let destino = h.para
    if (accion === 'redirigir') {
      const r = empleado(para)
      if (!r || r.no === h.para || (r.no !== por && !gente(empleado(por)).some((e) => e.no === r.no)) || !puedeRecibir(a, r)) {
        return reply.code(400).send({ error: 'Redirige a alguien de tu equipo, del mismo nivel de puesto y del turno siguiente.' })
      }
      const usadas = herencias.filter((x) => x.resueltaPor === por && x.resueltaHoy === hoy && x.estado === 'redirigida').length
      if (usadas >= LIMITE) return reply.code(409).send({ error: 'Ya redirigiste 2 actividades hoy.' })
      destino = r.no
      h.redirigidaA = r.no
    }
    const creada = traspasar(a, destino, h.por, hoy)
    h.nueva = creada.id
    resolver(accion === 'redirigir' ? 'redirigida' : 'aceptada')
    return { ...vistaHerencia(h), creada }
  })


  app.post('/api/reportes', { schema: reporteSchema }, async (req, reply) => {
    const { por, empleados, desde, hasta, turno } = req.body
    const encargado = empleado(por)
    if (!encargado || !esEncargado(encargado)) return reply.code(403).send({ error: 'Solo los encargados generan reportes.' })
    const permitidos = [por, ...gente(encargado).map((e) => e.no)]
    if (!empleados.every((no) => permitidos.includes(no))) {
      return reply.code(403).send({ error: 'Solo puedes consultar a tu equipo.' })
    }
    // Incluye las heredadas: el reporte es el historial completo
    return actividades
      .filter((a) => empleados.includes(a.to) && a.date >= desde && a.date <= hasta && (!turno || a.shift === turno))
      .sort((a, b) => b.date.localeCompare(a.date) || b.at.localeCompare(a.at))
      .map((a) => {
        const e = empleado(a.to)
        return {
          id: a.id, date: a.date, shift: a.shift, at: a.at, text: a.text, pct: a.pct, status: a.status, note: a.note,
          mgr: a.mgr, inh: !!a.inh, heredadaA: a.handedTo && empleado(a.handedTo).name, prioridad: a.prioridad, criticidad: a.criticidad, cerrada: !!a.cerrada,
          no: a.to, doneAt: a.doneAt ?? (a.status === 'done' ? a.at : undefined), // para el comparativo
          name: e.name, role: e.role, dept: e.dept,
        }
      })
  })

  // Matriz de seguimiento del equipo entre dos fechas (hasta hoy):
  // - yield de diarias y de urgentes: realizadas ÷ las que cuentan. Las de hoy abiertas y las urgentes aún sin
  //   cerrar no cuentan todavía; una heredada cuenta una vez, en quien la recibió
  // - tiempo extra en minutos (validado, ver tiempoExtra, y el registrado) y asistencia según el checador, hasta
  //   ayer (la salida de hoy aún no ocurre)
  app.get('/api/matriz/:no', { schema: matrizSchema }, conEmpleado((u, req, reply) => {
    if (!esEncargado(u)) return reply.code(403).send({ error: 'Solo los encargados ven a su equipo.' })
    const { desde, hoy } = req.query
    if (!hoyValido(hoy)) return reply.code(400).send({ error: 'Revisa la fecha de tu equipo.' })
    const hasta = req.query.hasta < hoy ? req.query.hasta : hoy
    if (desde > hasta || sumarDias(desde, 366) < hasta) return reply.code(400).send({ error: 'Elige un periodo de hasta un año, sin fechas futuras.' })
    const hastaAyer = hasta < hoy ? hasta : sumarDias(hoy, -1)
    let habiles = 0
    for (let d = desde; d <= hastaAyer; d = diaSiguiente(d)) habiles += diaHabil(d)
    const periodo = vigentes().filter((a) => a.date >= desde && a.date <= hasta)
    const yieldDe = (acts) => [acts.filter((a) => a.status === 'done').length, acts.length]
    return gente(u)
      .sort((a, b) => RANGO[a.role] - RANGO[b.role] || a.name.localeCompare(b.name))
      .map(({ no, name, role, shift, boss }) => {
        const suyas = periodo.filter((a) => a.to === no)
        const marcas = checador.filter((r) => r.no === no && r.date >= desde && r.date <= hastaAyer)
        return {
          no, name, role, shift, boss,
          diarias: yieldDe(suyas.filter((a) => a.prioridad !== 'urgente' && (a.status === 'done' || a.date < hoy))),
          urgentes: yieldDe(suyas.filter((a) => a.prioridad === 'urgente' && (a.status === 'done' || a.cerrada))),
          extra: marcas.reduce((suma, r) => suma + tiempoExtra(r, shift), 0),
          extraPlan: marcas.reduce((suma, r) => suma + (r.extraPlan ?? 0), 0),
          asistencia: [marcas.filter((r) => diaHabil(r.date)).length, habiles],
        }
      })
  }))

  // ── Super administrador ──────────────────────────────────────────────────────────────────────────────────
  // Todo /api/admin/ exige sesión de super administrador (preHandler). Los cambios piden además volver a
  // escribir su contraseña: vale 5 minutos; 5 intentos fallidos cierran su sesión
  const CONFIRMACION = 5 * 60_000
  const confirmado = (req, reply) => {
    if (req.sesion.confirmado > Date.now()) return true
    reply.code(403).send({ error: 'Confirma tu contraseña para continuar.', confirmar: true })
    return false
  }
  app.post('/api/admin/confirmar', { schema: confirmarSchema }, async (req, reply) => {
    const yo = empleado(req.sesion.no)
    if (!(await passwordCorrecta(yo.password, req.body.password))) {
      registrar(req, 'admin-confirmacion-fallida', { no: yo.no, ok: false })
      req.sesion.fallos = (req.sesion.fallos ?? 0) + 1
      if (req.sesion.fallos >= 5) {
        sesiones.delete(tokenDe(req))
        return reply.code(401).send({ error: 'Tu sesión terminó. Vuelve a iniciar sesión.', sesion: false })
      }
      return reply.code(401).send({ error: 'La contraseña no es correcta.' })
    }
    Object.assign(req.sesion, { confirmado: Date.now() + CONFIRMACION, fallos: 0 })
    registrar(req, 'admin-confirmacion', { no: yo.no })
    return { hasta: new Date(req.sesion.confirmado).toISOString() }
  })

  const ultimoAcceso = (no) => registros.findLast((r) => r.no === no && r.evento === 'login')?.at ?? null
  const vistaUsuario = (u) => ({
    no: u.no, name: u.name, email: u.email, role: u.role, sa: esSA(u), dept: u.dept, shift: u.shift, area: u.area,
    boss: u.boss, bossName: empleado(u.boss)?.name, activo: u.activo !== false, prueba: !!u.prueba, mfa: !!u.totp, ajustes: !!u.ajustes,
    sinPassword: !u.password, porRegistrar: !!u.porRegistrar, debeCambiar: !!u.debeCambiar, pwdChanged: u.pwdChanged, diasPassword: diasPassword(u),
    ultimoAcceso: ultimoAcceso(u.no),
  })
  app.get('/api/admin/usuarios', async () =>
    usuarios.map(vistaUsuario).sort((a, b) => a.sa - b.sa || a.name.localeCompare(b.name)))

  // Sacar a un super administrador del departamento al que lo integró un gerente: vuelve a solo administrar.
  // Si alguien está a su cargo, primero hay que moverlo (Jerarquía)
  app.post('/api/admin/usuarios/:empleado/sacar-depto', { schema: accionAdminSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = empleado(req.params.empleado)
    if (!esSA(u) || !u.dept) return reply.code(404).send({ error: 'Ese super administrador no está en un departamento.' })
    if (usuarios.some((x) => x.boss === u.no)) return reply.code(409).send({ error: 'Tiene gente a su cargo: muévela primero en Jerarquía.' })
    usuarios.forEach((x) => { if (x.ayudantes?.includes(u.no)) x.ayudantes = x.ayudantes.filter((n) => n !== u.no) })
    Object.assign(u, { role: 'sa', dept: null, boss: null, ayudantes: [], area: 'Administración' })
    registrar(req, 'admin-usuario', { no: u.no, por: req.sesion.no, detalle: 'fuera del departamento' })
    return vistaUsuario(u)
  })

  // Quién recibe el cambio: existe y no es super administrador (esas cuentas se manejan en el servidor)
  const destino = (req, reply) => {
    const u = empleado(req.params.empleado)
    if (!u) { reply.code(404).send({ error: 'Empleado no encontrado.' }); return null }
    if (esSA(u)) { reply.code(403).send({ error: 'Las cuentas de super administrador se manejan en el servidor.' }); return null }
    return u
  }
  const cerrarSesionesDe = (no) => sesiones.forEach((s, token) => s.no === no && sesiones.delete(token))

  app.patch('/api/admin/usuarios/:empleado', { schema: editarUsuarioSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = destino(req, reply)
    if (!u) return
    const { shift, role, activo } = req.body
    const name = req.body.name?.trim()
    if (role && role !== u.role) {
      // Igual que la plantilla: su encargado de mayor puesto y su gente de menor, para que la jerarquía no haga ciclos
      const jefe = empleado(u.boss)
      if (jefe && !lidera(jefe.role, role)) return reply.code(400).send({ error: 'Su encargado debe ser de mayor puesto: cambia primero a su encargado.' })
      if (usuarios.some((x) => x.boss === u.no && !lidera(role, x.role))) {
        return reply.code(400).send({ error: 'Tiene a su cargo personas de igual o mayor puesto: cámbialas primero.' })
      }
    }
    const cambios = Object.entries({ name, shift, role, activo }).filter(([k, v]) => v !== undefined && v !== (k === 'activo' ? u.activo !== false : u[k]))
    if (!cambios.length) return vistaUsuario(u)
    for (const [k, v] of cambios) u[k] = v
    if (activo === false) cerrarSesionesDe(u.no) // sin acceso: fuera de inmediato
    registrar(req, 'admin-usuario', { no: u.no, por: req.sesion.no, detalle: cambios.map(([k, v]) => `${k}=${v}`).join(', ') })
    return vistaUsuario(u)
  })

  // Contraseña temporal: se muestra una sola vez, cierra sus sesiones y al entrar debe cambiarla
  app.post('/api/admin/usuarios/:empleado/password', { schema: accionAdminSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = destino(req, reply)
    if (!u) return
    const temporal = passwordTemporal()
    Object.assign(u, { password: await hashPassword(temporal), pwdChanged: ahora(), debeCambiar: true })
    cerrarSesionesDe(u.no)
    registrar(req, 'admin-password', { no: u.no, por: req.sesion.no })
    return { temporal }
  })

  // Reiniciar MFA (perdió el teléfono): en su próximo login vuelve a vincular la app
  app.post('/api/admin/usuarios/:empleado/mfa', { schema: accionAdminSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = destino(req, reply)
    if (!u) return
    delete u.totp
    delete u.totpPaso
    cerrarSesionesDe(u.no)
    registrar(req, 'admin-mfa', { no: u.no, por: req.sesion.no })
    return vistaUsuario(u)
  })

  // Respaldo descargable de toda la base (sin sesiones). Trae contraseñas cifradas y secretos del MFA: pide confirmar
  // y queda registrado. Se restaura con npm run restaurar -- archivo.json
  app.post('/api/admin/respaldo', async (req, reply) => {
    if (!confirmado(req, reply)) return
    registrar(req, 'admin-respaldo', { por: req.sesion.no })
    return respaldo(app.estado)
  })

  // Cuentas de prueba para revisar la app (contraseña demo1234, sin código de la app) en el departamento Pruebas:
  // gerente → Full → técnico e Ing. Jr. Si ya existen se reactivan con esa contraseña. CUENTAS_PRUEBA=no las apaga todas
  const DE_PRUEBA = [
    { no: '80001', name: 'Gerente Prueba', email: 'gerente@prueba.local', role: 'gte', boss: null, area: 'Gerencia' },
    { no: '80004', name: 'Full Prueba', email: 'full@prueba.local', role: 'full', boss: '80001', area: 'Pruebas' },
    { no: '80002', name: 'Técnico Prueba', email: 'tecnico@prueba.local', role: 'tec', boss: '80004', area: 'Pruebas' },
    { no: '80003', name: 'Junior Prueba', email: 'junior@prueba.local', role: 'jr', boss: '80004', area: 'Pruebas' },
  ]
  // Actividades de muestra de hoy para ver el Kanban, Monitoreo, el historial y el árbol con datos: [para, de, texto,
  // estado, criticidad o 'urgente-vencida' (urgente que se cerró incompleta: por revisar), comentario]. No se repiten
  const MUESTRA = [
    ['80001', '80001', 'Revisar los indicadores del departamento', 'progress', 'alta'],
    ['80001', '80001', 'Preparar la junta semanal con el equipo', 'pending', 'normal'],
    ['80004', '80001', 'Revisar indicadores del turno', 'progress', 'normal', '¿Puedes incluir el yield de ayer?'],
    ['80004', '80001', 'Auditoría de 5S en la línea 2', 'done', 'alta'],
    ['80002', '80004', 'Revisar presión del circuito de enfriamiento', 'pending', 'alta'],
    ['80002', '80004', 'Cambiar filtro de la estación 2', 'progress', 'normal', 'Ya pedí el filtro al almacén.'],
    ['80002', '80004', 'Reparar fuga en la válvula V-3', 'incomplete', 'urgente-vencida'],
    ['80003', '80004', 'Actualizar la hoja de WIP', 'pending', 'nueva'],
    ['80003', '80004', 'Prueba de fuga en la unidad de muestra', 'done', 'critica'],
  ]
  app.post('/api/admin/cuentas-prueba', async (req, reply) => {
    if (!confirmado(req, reply)) return
    if (!cuentasPrueba) return reply.code(409).send({ error: 'Las cuentas de prueba están apagadas: quita CUENTAS_PRUEBA=no en el servidor y reinícialo.' })
    if (DE_PRUEBA.some((c) => usuarios.some((u) => !u.prueba && (u.no === c.no || u.email === c.email)))) {
      return reply.code(409).send({ error: 'Un número o correo de las cuentas de prueba ya es de una cuenta real.' })
    }
    if (!departamentos.some((d) => d.clave === 'pruebas')) departamentos.push({ clave: 'pruebas', nombre: 'Pruebas', gerente: '80001' })
    for (const c of DE_PRUEBA) {
      const u = empleado(c.no) ?? usuarios[usuarios.push({}) - 1]
      // Sin ayudantes: la jerarquía de prueba vuelve a quedar limpia
      Object.assign(u, c, { dept: 'pruebas', shift: 'A', prueba: true, activo: true, password: hashSync('demo1234'), pwdChanged: ahora(), porRegistrar: false, debeCambiar: false, ayudantes: [] })
    }
    const at = ahora()
    for (const [to, by, text, status, nivel, comentario] of MUESTRA) {
      if (actividades.some((a) => a.to === to && a.text === text)) continue
      const urgente = nivel === 'urgente-vencida'
      actividades.push({
        id: siguienteId(actividades), to, by, date: at.slice(0, 10), shift: 'A', at, text, pct: status === 'done' ? 100 : 0, status, mgr: '', note: '',
        ...(urgente ? { prioridad: 'urgente', cierreTurno: at, cerrada: true } : { criticidad: nivel }),
        ...(status === 'done' && { doneAt: at }),
        ...(comentario && { comentarios: [{ por: by === to ? to : by, at, texto: comentario }] }),
      })
    }
    registrar(req, 'admin-cuentas-prueba', { por: req.sesion.no })
    return DE_PRUEBA.map((c) => vistaUsuario(empleado(c.no)))
  })

  // Plantillas: quién viene en la plantilla de su departamento y si ya se registró, y los intentos de registro que no
  // coincidieron (número y correo escritos) para validarlos contra el sistema
  app.get('/api/admin/plantillas', async () => ({
    personas: usuarios.filter((u) => u.role !== 'sa').map(vistaUsuario).sort((a, b) => b.porRegistrar - a.porRegistrar || a.name.localeCompare(b.name)),
    rechazados: registros.filter((r) => r.evento === 'registro-rechazado').slice(-100).reverse(),
  }))
  // Nuevo gerente: con la base vacía (o un departamento sin gerente) el super administrador lo da de alta por
  // registrar; el gerente se registra en la app con su número y correo y carga la plantilla de su gente. El
  // departamento se crea si no existe; uno que ya tiene gerente no se le quita
  const gerenteSchema = {
    body: objeto(['por', 'no', 'name', 'email', 'shift', 'departamento'], {
      por: noEmpleado, no: noEmpleado, name: { type: 'string', minLength: 3, maxLength: 100, pattern: '\\S' },
      email: { type: 'string', format: 'email', maxLength: 100 }, shift: { enum: ['A', 'B', 'C', 'D'] },
      departamento: { type: 'string', minLength: 3, maxLength: 60, pattern: '\\S' },
    }),
  }
  app.post('/api/admin/gerentes', { schema: gerenteSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const { no, shift } = req.body
    const name = req.body.name.trim().replace(/\s+/g, ' ')
    const email = req.body.email.trim().toLowerCase()
    const nombre = req.body.departamento.trim().replace(/\s+/g, ' ')
    if (empleado(no)) return reply.code(409).send({ error: 'Ese número de empleado ya está registrado.' })
    if (usuarios.some((u) => u.email === email)) return reply.code(409).send({ error: 'Ese correo ya está registrado.' })
    let d = departamentos.find((x) => x.nombre.toLowerCase() === nombre.toLowerCase())
    if (d?.gerente && empleado(d.gerente)) return reply.code(409).send({ error: 'Ese departamento ya tiene gerente.' })
    if (!d) departamentos.push(d = { clave: claveNueva(nombre), nombre, gerente: null })
    d.gerente = no
    usuarios.push({ no, name, email, role: 'gte', dept: d.clave, boss: null, shift, area: 'Gerencia', pwdChanged: ahora(), password: null, porRegistrar: true })
    registrar(req, 'admin-gerente', { no, por: req.sesion.no, detalle: `${name} · ${nombre}` })
    return reply.code(201).send(vistaUsuario(empleado(no)))
  })

  // Solo filas por registrar: una cuenta ya registrada se cambia en Usuarios. Un número se corrige mientras nada lo
  // use aún (actividades, avisos); sus subordinados en la plantilla pasan al número nuevo
  const porRegistrar = (req, reply) => {
    const u = empleado(req.params.empleado)
    if (!u || esSA(u)) { reply.code(404).send({ error: 'Empleado no encontrado.' }); return null }
    if (!u.porRegistrar) { reply.code(409).send({ error: 'Ya se registró: sus datos se cambian en Usuarios.' }); return null }
    return u
  }
  const enUso = (no) => actividades.some((a) => a.to === no || a.by === no) || notificaciones.some((n) => n.for === no || n.who === no)
  app.patch('/api/admin/plantillas/:empleado', { schema: plantillaFilaSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = porRegistrar(req, reply)
    if (!u) return
    const { no = u.no } = req.body
    const email = req.body.email?.trim().toLowerCase() ?? u.email
    if (no !== u.no && empleado(no)) return reply.code(409).send({ error: 'Ese número de empleado ya está registrado.' })
    if (no !== u.no && enUso(u.no)) return reply.code(409).send({ error: 'Ya tiene actividades o avisos con este número: corrige la plantilla y vuelve a cargarla.' })
    if (email !== u.email && usuarios.some((x) => x.email === email)) return reply.code(409).send({ error: 'Ese correo ya está registrado.' })
    const antes = `${u.no} ${u.email}`
    usuarios.filter((x) => x.boss === u.no).forEach((x) => (x.boss = no))
    departamentos.filter((d) => d.gerente === u.no).forEach((d) => (d.gerente = no))
    Object.assign(u, { no, email })
    registrar(req, 'admin-plantilla', { no, por: req.sesion.no, detalle: `${antes} → ${no} ${email}` })
    return vistaUsuario(u)
  })
  app.delete('/api/admin/plantillas/:empleado', { schema: { params: plantillaFilaSchema.params, body: objeto(['por'], { por: noEmpleado }) } }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = porRegistrar(req, reply)
    if (!u) return
    if (usuarios.some((x) => x.boss === u.no) || departamentos.some((d) => d.gerente === u.no) || enUso(u.no)) {
      return reply.code(409).send({ error: 'Tiene personas a su cargo, un departamento o actividades: corrige la plantilla y vuelve a cargarla.' })
    }
    usuarios.splice(usuarios.indexOf(u), 1)
    registrar(req, 'admin-plantilla', { no: u.no, por: req.sesion.no, detalle: `eliminada: ${u.name} ${u.email}` })
    return { ok: true }
  })

  // ── Departamentos (super administrador): todos, con su gente; mover a alguien a otro departamento o sacarlo ──
  app.get('/api/admin/departamentos', async () => departamentos.map((d) => ({
    ...d, gerenteName: empleado(d.gerente)?.name ?? null,
    personas: usuarios.filter((u) => u.dept === d.clave).map(vistaUsuario).sort((a, b) => RANGO[a.role] - RANGO[b.role] || a.name.localeCompare(b.name)),
  })))
  const moverDeptoSchema = { ...porEmpleadoAdmin, body: objeto(['por', 'dept'], { por: noEmpleado, dept: { anyOf: [claveDepto, { type: 'null' }] }, boss: { anyOf: [noEmpleado, { type: 'null' }] } }) }
  // dept null: sale del departamento (la cuenta queda, sin departamento). Si lleva gente, primero hay que moverla
  app.post('/api/admin/usuarios/:empleado/departamento', { schema: moverDeptoSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const u = destino(req, reply)
    if (!u) return
    const { dept, boss = null } = req.body
    if (dept && !departamentos.some((d) => d.clave === dept)) return reply.code(404).send({ error: 'Departamento no encontrado.' })
    if (departamentos.some((x) => x.gerente === u.no)) return reply.code(409).send({ error: 'Dirige un departamento: no se mueve desde aquí.' })
    if (usuarios.some((x) => x.boss === u.no)) return reply.code(409).send({ error: 'Tiene gente a su cargo: muévela primero en Jerarquía.' })
    const jefe = boss && empleado(boss)
    if (dept && u.role !== 'gte' && !(jefe && jefe.dept === dept && lidera(jefe.role, u.role))) {
      return reply.code(400).send({ error: 'Elige un encargado de ese departamento que pueda tenerlo a su cargo.' })
    }
    usuarios.forEach((x) => { if (x.ayudantes?.includes(u.no)) x.ayudantes = x.ayudantes.filter((n) => n !== u.no) })
    Object.assign(u, { dept, boss: dept && u.role !== 'gte' ? boss : null, ayudantes: [] })
    if (dept) notificar({ for: u.no, kind: 'jerarquia', who: req.sesion.no, nuevo: u.boss ?? '' })
    registrar(req, 'admin-usuario', { no: u.no, por: req.sesion.no, detalle: dept ? `departamento=${dept}, encargado=${u.boss ?? '—'}` : 'sin departamento' })
    return vistaUsuario(u)
  })

  // ── Migrar actividades (en desarrollo y pruebas): filas de un Excel/CSV, con revisión antes de guardar ──────
  const filaMigrar = objeto(['para', 'texto', 'fecha', 'turno'], {
    para: { type: 'string', maxLength: 10 }, texto: { type: 'string', maxLength: 200 }, fecha: { type: 'string', maxLength: 10 },
    turno: { type: 'string', maxLength: 1 }, criticidad: { type: 'string', maxLength: 10 }, estado: { type: 'string', maxLength: 12 },
  })
  const migrarSchema = { body: objeto(['por', 'filas'], { por: noEmpleado, filas: { type: 'array', minItems: 1, maxItems: 500, items: filaMigrar }, soloRevisar: { type: 'boolean' } }) }
  app.post('/api/actividades/migrar', { schema: migrarSchema }, async (req, reply) => {
    const { por, filas, soloRevisar } = req.body
    const yo = empleado(por)
    if (!esEncargado(yo)) return reply.code(403).send({ error: 'Solo los encargados migran actividades.' })
    const suyos = new Set(asignables(yo).map((e) => e.no))
    // Duplicada: misma persona, fecha, turno y texto (ya en el sistema o antes en el mismo archivo)
    const clave = (to, date, shift, text) => `${to}|${date}|${shift}|${text.trim().toLowerCase()}`
    const existentes = new Set(actividades.filter((a) => !a.eliminada).map((a) => clave(a.to, a.date, a.shift, a.text)))
    const enArchivo = filas.map((f) => clave(f.para, f.fecha, f.turno, f.texto))
    const revision = filas.map((f, i) => ({
      ...f,
      error: !suyos.has(f.para) ? 'Esa persona no está a tu cargo.'
        : f.texto.trim().length < 3 ? 'Falta la actividad.'
        : !/^\d{4}-\d{2}-\d{2}$/.test(f.fecha) || new Date(`${f.fecha}T00:00:00Z`).toISOString?.().slice(0, 10) !== f.fecha ? 'Fecha inválida (AAAA-MM-DD).'
        : !['A', 'B', 'C', 'D'].includes(f.turno) ? 'Turno inválido: 1, 2, 3 o 4.'
        : f.criticidad && !NIVELES_CRIT.includes(f.criticidad) ? 'Criticidad desconocida.'
        : f.estado && !ESTADOS.includes(f.estado) ? 'Estado desconocido.'
        : existentes.has(enArchivo[i]) ? 'Ya existe: misma persona, fecha, turno y actividad.'
        : enArchivo.indexOf(enArchivo[i]) !== i ? 'Repetida en el archivo.'
        : null,
    }))
    const conError = revision.filter((f) => f.error).length
    if (soloRevisar || conError) return reply.code(conError && !soloRevisar ? 400 : 200).send({ filas: revision, conError })
    const at = ahora()
    for (const f of filas) {
      const estado = f.estado || 'pending'
      actividades.push({
        id: siguienteId(actividades), to: f.para, by: por, date: f.fecha, shift: f.turno, at, text: f.texto.trim(),
        pct: estado === 'done' ? 100 : 0, status: estado, mgr: '', note: '', criticidad: f.criticidad || 'normal', migrada: true,
        ...(estado === 'done' && { doneAt: at }),
      })
    }
    registrar(req, 'migracion', { no: por, detalle: `${filas.length} actividades` })
    return { filas: revision, conError: 0, creadas: filas.length }
  })

  // Registros: solo lectura, del más nuevo al más viejo. q busca en número, nombre, usuario escrito, IP y detalle
  app.get('/api/admin/registros', { schema: registrosSchema }, async (req) => {
    const { q, evento, desde, hasta } = req.query
    const texto = q?.trim().toLowerCase()
    return registros.filter((r) => {
      const dia = r.at.slice(0, 10)
      if ((evento && r.evento !== evento) || (desde && dia < desde) || (hasta && dia > hasta)) return false
      return !texto || [r.no, empleado(r.no)?.name, r.usuario, r.ip, r.detalle, empleado(r.por)?.name].some((v) => v?.toLowerCase().includes(texto))
    }).slice(-1000).reverse().map((r) => ({ ...r, name: empleado(r.no)?.name, porName: empleado(r.por)?.name }))
  })

  // Borrar los anteriores a una fecha (no sueltos: un registro de auditoría no se edita). El borrado queda registrado
  app.post('/api/admin/registros/purgar', { schema: purgarSchema }, async (req, reply) => {
    if (!confirmado(req, reply)) return
    const antes = registros.length
    for (let i = registros.length - 1; i >= 0; i--) if (registros[i].at.slice(0, 10) < req.body.antes) registros.splice(i, 1)
    const borrados = antes - registros.length
    registrar(req, 'registros-purgados', { no: req.sesion.no, por: req.sesion.no, detalle: `${borrados} anteriores a ${req.body.antes}` })
    return { borrados }
  })

  // Lo que se guarda en PostgreSQL (server/db.js)
  app.decorate('estado', { usuarios, actividades, notificaciones, herencias, guardadas, feedback, adjuntos, departamentos, checador, registros, sesiones, ultimosIds })

  if (existsSync(dist)) {
    app.register(fastifyStatic, {
      root: dist,
      preCompressed: true, // .br / .gz de scripts/comprimir.js (npm run build)
      // Los archivos de /assets llevan un hash en el nombre: nunca cambian, el navegador puede guardarlos para siempre
      setHeaders: (reply, ruta) => {
        if (ruta.includes('/assets/')) reply.header('cache-control', 'public, max-age=31536000, immutable')
      },
    })
  }

  return app
}
