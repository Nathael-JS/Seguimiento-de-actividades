import { Fragment, Suspense, lazy, useCallback, useEffect, useRef, useState } from 'react'
import { api, cierreTurno, horas, hoy, inicioDeHoy, modulosDe, rol } from './comun.js'
import Icono from './Icono.jsx'
import { Avatar, BotonIdioma, BotonTema, Firma, ItemNotificacion, Logo, SiFalla } from './ui.jsx'
import { t } from './i18n.js'
import Inicio from './Inicio.jsx'

// Una página por cada módulo de MODULOS. Inicio viene incluida; las demás se descargan al abrirlas por primera
// vez (la app abre más rápido y cada quien baja solo los módulos de su rol)
const PAGINAS = {
  inicio: Inicio,
  'mis-actividades': lazy(() => import('./MisActividades.jsx')),
  monitoreo: lazy(() => import('./Monitoreo.jsx')),
  reportes: lazy(() => import('./Reportes.jsx')),
  tablero: lazy(() => import('./Tablero.jsx')),
  herencias: lazy(() => import('./Herencias.jsx')),
  matriz: lazy(() => import('./Matriz.jsx')),
  jerarquia: lazy(() => import('./Jerarquia.jsx')),
  buzon: lazy(() => import('./Buzon.jsx')),
  departamentos: lazy(() => import('./Departamentos.jsx')),
  ajustes: lazy(() => import('./Ajustes.jsx')),
  usuarios: lazy(() => import('./Admin.jsx').then((m) => ({ default: m.Usuarios }))),
  registros: lazy(() => import('./Admin.jsx').then((m) => ({ default: m.Registros }))),
  plantillas: lazy(() => import('./Admin.jsx').then((m) => ({ default: m.Plantillas }))),
  'admin-deptos': lazy(() => import('./Admin.jsx').then((m) => ({ default: m.DepartamentosAdmin }))),
  perfil: lazy(() => import('./Perfil.jsx')),
  feedback: lazy(() => import('./Feedback.jsx')),
}

const horaActual = () => new Date().toTimeString().slice(0, 5) // "14:05", hora local
const OPCIONES_EXTRA = Array.from({ length: 12 }, (_, i) => (i + 1) * 30) // de 30 min a 6 h

// #monitoreo?lider=10112 → 'monitoreo' (lo que va después de ? lo lee la página)
const rutaDe = (hash) => hash.slice(1).split('?')[0] || 'inicio'

export default function Shell({ user, onLogout, avisoInicial }) {
  const modulos = modulosDe(user)
  const [hash, setHash] = useState(location.hash)
  const ruta = rutaDe(hash)
  const [menuAbierto, setMenuAbierto] = useState(false)
  // Escritorio: el menú se pliega a una barra de iconos para dar más espacio a la página (se recuerda en el navegador)
  const [plegado, setPlegado] = useState(() => { try { return localStorage.getItem('menu-plegado') === '1' } catch { return false } })
  function plegar() {
    setPlegado(!plegado)
    try { localStorage.setItem('menu-plegado', plegado ? '0' : '1') } catch { /* sin almacenamiento: solo esta vez */ }
  }
  // Con muchas opciones (Gerencia) se separan por grupo; con pocas, una lista corta se lee sola
  const conGrupos = modulos.length > 6
  const [datos, setDatos] = useState(null)
  const [error, setError] = useState('')
  const [aviso, setAviso] = useState(avisoInicial ?? '')
  const [dia, setDia] = useState(hoy)
  const [ahora, setAhora] = useState(Date.now)
  const [jornada, setJornada] = useState(null) // { fecha, entrada, salida, extraPlan } de hoy (o de anoche, turno 3)
  const salir = useRef(null)
  const extra = useRef(null)
  const temporizador = useRef(null)

  useEffect(() => {
    const cambio = () => {
      setHash(location.hash)
      setMenuAbierto(false)
    }
    addEventListener('hashchange', cambio)
    return () => removeEventListener('hashchange', cambio)
  }, [])

  useEffect(() => {
    if (!menuAbierto) return
    const escape = (e) => e.key === 'Escape' && setMenuAbierto(false)
    addEventListener('keydown', escape)
    return () => removeEventListener('keydown', escape)
  }, [menuAbierto])

  // Indicadores y notificaciones; se vuelven a pedir al cambiar de página para ver lo que hicieron otros.
  // hoy hace que el servidor genere los avisos de atraso con la fecha local
  // Aviso emergente: las notificaciones sin leer que no estaban en la carga anterior. La primera carga no avisa
  // (son las de antes de entrar); si llegan varias juntas se muestra la más nueva y cuántas más hay
  const conocidas = useRef(null)
  const [emergente, setEmergente] = useState(null)
  const temporizadorEmergente = useRef(null)
  const cerrarEmergente = useCallback(() => { clearTimeout(temporizadorEmergente.current); setEmergente(null) }, [])
  const avisarNuevas = useCallback((lista) => {
    const nuevas = conocidas.current ? lista.filter((n) => !n.read && !conocidas.current.has(n.id)) : []
    conocidas.current = new Set(lista.map((n) => n.id))
    if (!nuevas.length) return
    clearTimeout(temporizadorEmergente.current)
    setEmergente({ n: nuevas[0], mas: nuevas.length - 1 })
    temporizadorEmergente.current = setTimeout(() => setEmergente(null), 8000)
  }, [])
  const recargar = useCallback(
    () => api(`/api/inicio/${user.no}?desde=${encodeURIComponent(inicioDeHoy())}&hoy=${hoy()}`)
      .then((d) => { avisarNuevas(d.notificaciones); setDatos(d); setError('') }).catch((e) => setError(e.message)),
    [user.no, avisarNuevas],
  )
  useEffect(() => { recargar() }, [recargar, ruta])
  // Avisos al momento: contador y Buzón se actualizan solos cada 30 s mientras la pestaña está a la vista
  useEffect(() => {
    const id = setInterval(() => {
      if (document.visibilityState !== 'visible') return
      recargar()
      setDia(hoy()) // si la pestaña sigue abierta al día siguiente, se vuelve a marcar la asistencia
      setAhora(Date.now()) // el botón de salida aparece solo cuando toca
    }, 30_000)
    return () => clearInterval(id)
  }, [recargar])

  const avisar = useCallback((mensaje) => {
    clearTimeout(temporizador.current)
    setAviso(mensaje)
    temporizador.current = setTimeout(() => setAviso(''), 3000)
  }, [])
  // Al pasar a otra cuenta porque se entró con ella en otra pestaña: el aviso dura más, hay que leerlo
  useEffect(() => {
    if (!avisoInicial) return
    const id = setTimeout(() => setAviso(''), 10_000)
    return () => clearTimeout(id)
  }, [avisoInicial])

  // Asistencia: al abrir la app (y al cambiar el día con la pestaña abierta), la primera vez del día queda la entrada
  useEffect(() => {
    if (user.role === 'sa') return
    api(`/api/asistencia/${user.no}`, { method: 'POST', body: { hoy: dia, hora: horaActual() } })
      .then((r) => {
        setJornada(r.fecha ? r : null)
        if (r.nueva) avisar(t('Bienvenido, {nombre}: asistencia checada a las {hora}.', { nombre: user.name.split(' ')[0], hora: r.entrada }))
      })
      .catch(() => { /* sin red: se marca la próxima vez que abra la app */ })
  }, [user, avisar, dia])

  // Salida: el botón aparece 30 min antes del fin del turno y sigue ahí hasta marcarla
  const puedeSalir = jornada && !jornada.salida && ahora >= cierreTurno(jornada.fecha, user.shift) - 30 * 60_000
  const marcarSalida = () => {
    api(`/api/salida/${user.no}`, { method: 'POST', body: { hoy: hoy(), hora: horaActual() } })
      .then((r) => {
        setJornada(r)
        avisar(r.extra ? t('Salida marcada a las {hora}. Tiempo extra: {h} h.', { hora: r.salida, h: horas(r.extra) })
          : r.extraPlan ? t('Salida marcada a las {hora}. El tiempo extra no cuenta: saliste antes de 15 min después del fin del turno.', { hora: r.salida })
          : t('Salida marcada a las {hora}.', { hora: r.salida }))
      })
      .catch((e) => avisar(e.message))
  }
  const registrarExtra = (e) => {
    e.preventDefault()
    const minutos = Number(new FormData(e.target).get('minutos'))
    api(`/api/extra/${user.no}`, { method: 'POST', body: { hoy: hoy(), minutos } })
      .then((r) => {
        setJornada(r)
        extra.current.close()
        avisar(t('Tiempo extra registrado: {h} h. Cuenta si marcas tu salida más de 15 min después del fin del turno.', { h: horas(minutos) }))
      })
      .catch((err) => avisar(err.message))
  }

  async function cerrarSesion() {
    // Aunque falle la red se sale de la pantalla; la cookie se borra en la siguiente salida o al cerrar el navegador
    await api('/api/logout', { method: 'POST' }).catch(() => {})
    history.replaceState(null, '', location.pathname)
    onLogout()
  }

  // Una ruta que no existe o que no corresponde al rol muestra Inicio
  const actual = modulos.find((m) => m.ruta === ruta) ?? modulos[0]
  const sinLeer = datos?.notificaciones.filter((n) => !n.read).length
  const Pagina = PAGINAS[actual.ruta]

  return (
    <div className={`shell${menuAbierto ? ' nav-open' : ''}${plegado ? ' plegado' : ''}`}>
      <aside className="side" aria-label={t('Menú')}>
        <div className="side-cabeza">
          <div className="brandname"><Logo /><span className="etq">{t('Seguimiento de Actividades')}</span></div>
          <button type="button" className="plegar" onClick={plegar} aria-expanded={!plegado} aria-label={t(plegado ? 'Desplegar menú' : 'Plegar menú')}
            title={t(plegado ? 'Desplegar menú' : 'Plegar menú')}>
            <Icono nombre="panel" />
          </button>
        </div>
        {/* Cualquier clic en el menú lo cierra en móvil, también el de la página actual (no dispara hashchange) */}
        <nav className="nav" onClick={() => setMenuAbierto(false)}>
          {modulos.map((m, i) => (
            <Fragment key={m.ruta}>
              {conGrupos && m.grupo !== modulos[i - 1]?.grupo && <span className="nav-grupo"><span className="etq">{t(m.grupo)}</span></span>}
              {/* data-etq: el nombre que aparece junto al icono con el menú plegado */}
              <a href={`#${m.ruta}`} aria-current={m === actual ? 'page' : undefined} data-etq={t(m.titulo)}>
                <Icono nombre={m.icono} />
                <span className="etq">{t(m.titulo)}</span>
                {m.ruta === 'buzon' && sinLeer > 0 && <span className="count">{sinLeer}<span className="sr"> {t('sin leer')}</span></span>}
              </a>
            </Fragment>
          ))}
          <button type="button" onClick={() => salir.current.showModal()} data-etq={t('Cerrar sesión')}>
            <Icono nombre="logout" /><span className="etq">{t('Cerrar sesión')}</span>
          </button>
        </nav>
        <div className="spacer" />
        <a className="me" href="#perfil" data-etq={user.name} onClick={() => setMenuAbierto(false)}>
          <Avatar no={user.no} name={user.name} />
          <div className="etq"><b>{user.name}</b><div style={{ opacity: 0.75 }}>{rol(user.role)} · {user.no}</div></div>
        </a>
      </aside>

      <div className="backdrop" aria-hidden="true" onClick={() => setMenuAbierto(false)} />

      <div className="main">
        <header className="top">
          <button className="iconbtn menu" aria-label={t('Menú')} aria-expanded={menuAbierto} onClick={() => setMenuAbierto(!menuAbierto)}>
            <Icono nombre="menu" />
          </button>
          <div className="spacer" />
          {puedeSalir && (
            <div className="salida">
              <button className="btn btn-ghost" onClick={() => extra.current.showModal()}>
                <Icono nombre="clock" />{jornada.extraPlan ? t('Tiempo extra · {h} h', { h: horas(jornada.extraPlan) }) : t('Tiempo extra')}
              </button>
              <button className="btn btn-primary" onClick={marcarSalida}><Icono nombre="logout" />{t('Marcar salida')}</button>
            </div>
          )}
          <BotonIdioma />
          <BotonTema />
          <a className="iconbtn" href="#buzon" aria-label={t('Notificaciones')}>
            <Icono nombre="bell" />
            {sinLeer > 0 && <span className="dot" />}
          </a>
        </header>
        <main className="page">
          {/* key: cambiar de dirección (también solo el ?lider=) vuelve a montar la página con su estado inicial */}
          <SiFalla key={hash}>
            <Suspense fallback={<p className="muted">{t('Cargando…')}</p>}>
              <Pagina user={user} modulos={modulos} datos={datos} error={error} recargar={recargar} avisar={avisar} />
            </Suspense>
          </SiFalla>
        </main>
        <Firma />
      </div>

      <div className="toast" role="status">{aviso && <><Icono nombre="check" />{aviso}</>}</div>

      <div className="emergente" role="status" aria-live="polite">
        {emergente && (
          <div className="card emergente-tarjeta" key={emergente.n.id} onMouseEnter={() => clearTimeout(temporizadorEmergente.current)}>
            <div className="row between">
              <b className="emergente-titulo"><Icono nombre="bell" />{t('Nueva notificación')}</b>
              <button className="iconbtn" aria-label={t('Cerrar')} onClick={cerrarEmergente}>×</button>
            </div>
            <ul className="list notif-list" onClick={cerrarEmergente}>
              <ItemNotificacion n={emergente.n} user={user} recargar={recargar} avatar />
            </ul>
            {emergente.mas > 0 && <a className="meta" href="#buzon" onClick={cerrarEmergente}>{t('y {n} más en el Buzón', { n: emergente.mas })}</a>}
          </div>
        )}
      </div>

      <dialog ref={extra} className="card modal" aria-labelledby="extra-titulo">
        <form onSubmit={registrarExtra} style={{ display: 'contents' }}>
          <h2 id="extra-titulo" className="card-title" style={{ margin: 0 }}>{t('¿Cuánto tiempo extra te quedarás?')}</h2>
          <p className="muted">{t('Queda registrado. Al marcar tu salida cuenta lo que te quedaste de verdad (hasta lo registrado), solo si pasa de 15 min después del fin del turno.')}</p>
          <label className="field"><span>{t('Tiempo extra')}</span>
            <select name="minutos" key={jornada?.extraPlan} defaultValue={jornada?.extraPlan || 60}>
              {OPCIONES_EXTRA.map((m) => <option key={m} value={m}>{horas(m)} h</option>)}
            </select>
          </label>
          <div className="row end">
            <button type="button" className="btn btn-ghost" onClick={() => extra.current.close()}>{t('Cancelar')}</button>
            <button className="btn btn-primary">{t('Registrar')}</button>
          </div>
        </form>
      </dialog>

      <dialog ref={salir} className="card modal" aria-labelledby="salir-titulo">
        <span className="warn-ic"><Icono nombre="alert" /></span>
        <h2 id="salir-titulo" className="card-title" style={{ margin: 0 }}>{t('¡Estás a punto de cerrar sesión!')}</h2>
        <p className="muted">{t('Verifica tus registros y haz los respectivos guardados antes de salir.')}</p>
        <div className="row end">
          <button className="btn btn-ghost" onClick={() => salir.current.close()} autoFocus>{t('Cancelar')}</button>
          <button className="btn btn-danger" onClick={cerrarSesion}>{t('Cerrar sesión')}</button>
        </div>
      </dialog>
    </div>
  )
}
