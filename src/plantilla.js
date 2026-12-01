// Filas de la plantilla de departamento (Excel) → lo que espera POST /api/departamentos/:clave/plantilla.
// Aquí solo se revisa el formato de cada celda; las reglas entre personas (encargado, correos) las revisa el servidor
const normal = (v) => String(v ?? '').normalize('NFD').replace(/[̀-ͯ]/g, '').trim().toLowerCase()

// Encabezados aceptados, en español o en inglés
const COLUMNAS = {
  no: ['numero', 'numero de empleado', 'no', 'no.', 'number', 'employee number'],
  name: ['nombre', 'name'],
  email: ['correo', 'correo electronico', 'email', 'e-mail'],
  role: ['puesto', 'role', 'position'],
  shift: ['turno', 'shift'],
  area: ['area'],
  boss: ['encargado', 'jefe', 'supervisor', 'manager'],
}
const PUESTOS = {
  tec: ['tecnico', 'technician', 'tec'],
  jr: ['ing. jr', 'ing jr', 'jr', 'jr. engineer', 'jr engineer'],
  full: ['ing. full', 'ing full', 'full', 'full engineer'],
  sr: ['senior', 'sr'],
}

export function filasDePlantilla(hoja) {
  const [encabezado = [], ...resto] = hoja
  const indice = Object.fromEntries(Object.entries(COLUMNAS).map(([k, nombres]) => [k, encabezado.findIndex((h) => nombres.includes(normal(h)))]))
  const faltan = Object.entries(indice).filter(([k, i]) => i < 0 && k !== 'area').map(([k]) => k)
  if (faltan.length) return { faltan, filas: [] }
  const filas = resto
    .map((celdas, i) => ({ celdas, renglon: i + 2 })) // el renglón como lo ve Excel (1 es el encabezado)
    .filter(({ celdas }) => celdas.some((c) => String(c ?? '').trim()))
    .map(({ celdas, renglon }) => {
      const valor = (k) => (indice[k] < 0 ? '' : String(celdas[indice[k]] ?? '').trim())
      const puesto = normal(valor('role'))
      const fila = {
        no: valor('no'), name: valor('name'), email: valor('email'),
        role: Object.keys(PUESTOS).find((k) => PUESTOS[k].includes(puesto)) ?? '',
        // Turno 1 a 4 (o A a D): se guarda con su clave interna
        shift: { 1: 'A', 2: 'B', 3: 'C', 4: 'D' }[valor('shift')] ?? valor('shift').toUpperCase(), area: valor('area'), boss: valor('boss'),
      }
      const error =
        !/^\d{4,10}$/.test(fila.no) ? 'Número de empleado inválido (4 a 10 dígitos).'
          : fila.name.length < 3 ? 'Falta el nombre.'
          : fila.email && !/^\S+@\S+\.\S+$/.test(fila.email) ? 'Correo inválido.' // vacío: personal temporal
          : !fila.role ? 'Puesto desconocido: usa Técnico, Ing. Jr, Ing. Full o Senior.'
          : !['A', 'B', 'C', 'D'].includes(fila.shift) ? 'Turno inválido: 1, 2, 3 o 4.'
          : !/^\d{1,10}$/.test(fila.boss) ? 'Falta el número del encargado.'
          : null
      return { renglon, fila, error }
    })
  return { faltan, filas }
}

// ── Migrar actividades: filas de un Excel o CSV → lo que espera POST /api/actividades/migrar ──────────────────
const COLUMNAS_MIGRAR = {
  para: ['numero', 'numero de empleado', 'no', 'no.', 'persona', 'empleado', 'number', 'employee'],
  texto: ['actividad', 'tarea', 'descripcion', 'activity', 'task'],
  fecha: ['fecha', 'date'],
  turno: ['turno', 'shift'],
  criticidad: ['criticidad', 'prioridad', 'criticality', 'priority'],
  estado: ['estado', 'status'],
}
const CRIT = { simple: 'simple', normal: 'normal', media: 'normal', alta: 'alta', high: 'alta', critica: 'critica', critical: 'critica', low: 'simple', baja: 'simple' }
const EST = { pendiente: 'pending', pending: 'pending', 'en proceso': 'progress', 'in progress': 'progress', realizada: 'done', hecha: 'done', done: 'done', incompleta: 'incomplete', incomplete: 'incomplete' }
// Fecha de Excel (Date), AAAA-MM-DD o DD/MM/AAAA → AAAA-MM-DD
const fechaIso = (v) => {
  if (v instanceof Date) return v.toISOString().slice(0, 10)
  const s = String(v ?? '').trim()
  const m = s.match(/^(\d{1,2})[/-](\d{1,2})[/-](\d{4})$/)
  return m ? `${m[3]}-${m[2].padStart(2, '0')}-${m[1].padStart(2, '0')}` : s.slice(0, 10)
}

export function filasDeMigracion(hoja) {
  const [encabezado = [], ...resto] = hoja
  const indice = Object.fromEntries(Object.entries(COLUMNAS_MIGRAR).map(([k, nombres]) => [k, encabezado.findIndex((h) => nombres.includes(normal(h)))]))
  const faltan = ['para', 'texto', 'fecha', 'turno'].filter((k) => indice[k] < 0)
  if (faltan.length) return { faltan, filas: [] }
  const valor = (celdas, k) => (indice[k] < 0 ? '' : celdas[indice[k]])
  const filas = resto.filter((c) => c.some((x) => String(x ?? '').trim())).map((c) => ({
    para: String(valor(c, 'para') ?? '').trim(), texto: String(valor(c, 'texto') ?? '').trim().slice(0, 200), fecha: fechaIso(valor(c, 'fecha')),
    turno: ({ 1: 'A', 2: 'B', 3: 'C', 4: 'D' }[String(valor(c, 'turno')).trim()] ?? String(valor(c, 'turno') ?? '').trim().toUpperCase()).slice(0, 1),
    criticidad: CRIT[normal(valor(c, 'criticidad'))] ?? (normal(valor(c, 'criticidad')) ? normal(valor(c, 'criticidad')).slice(0, 10) : ''),
    estado: EST[normal(valor(c, 'estado'))] ?? (normal(valor(c, 'estado')) ? normal(valor(c, 'estado')).slice(0, 12) : ''),
  }))
  return { faltan, filas }
}

// CSV sencillo (coma o punto y coma, comillas dobles opcionales) → filas de celdas, como readSheet
export function leerCsv(texto) {
  const sep = (texto.split('\n')[0].match(/;/g)?.length ?? 0) > (texto.split('\n')[0].match(/,/g)?.length ?? 0) ? ';' : ','
  return texto.replace(/^\uFEFF/, '').split(/\r?\n/).filter((l) => l.trim()).map((linea) => {
    const celdas = []
    let actual = ''
    let comillas = false
    for (let i = 0; i < linea.length; i++) {
      const c = linea[i]
      if (c === '"' && comillas && linea[i + 1] === '"') { actual += '"'; i++ }
      else if (c === '"') comillas = !comillas
      else if (c === sep && !comillas) { celdas.push(actual); actual = '' }
      else actual += c
    }
    return [...celdas, actual]
  })
}
