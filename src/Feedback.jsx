import { useCallback, useEffect, useState } from 'react'
import { api, fechaHora } from './comun.js'
import Icono from './Icono.jsx'
import { Adjuntar, Adjuntos, Avatar } from './ui.jsx'
import { t } from './i18n.js'

// Feedback: cualquiera escribe a los administradores (con imágenes o PDF); el super administrador ve todos, responde
// y cambia el estado. El panel de arriba cuenta cuántos hay en cada estado y sirve de filtro
const ESTADOS = [['abierto', 'Abierto'], ['pendiente', 'Pendiente'], ['proceso', 'En proceso'], ['cerrado', 'Cerrado']]
const nombreEstado = (e) => t(ESTADOS.find(([k]) => k === e)?.[1] ?? e)

export default function Feedback({ user, avisar }) {
  const admin = user.sa || user.role === 'sa'
  const [lista, setLista] = useState(null)
  const [filtro, setFiltro] = useState('')
  // Desde un aviso del Buzón llega como #feedback?id=N: abre ese comentario
  const [abierto, setAbierto] = useState(() => Number(new URLSearchParams(location.hash.split('?')[1]).get('id')) || null)
  const [error, setError] = useState('')
  const cargar = useCallback(() => api(`/api/feedback/${user.no}`).then(setLista).catch((e) => setError(e.message)), [user.no])
  useEffect(() => { cargar() }, [cargar])

  if (error) return <p className="error" role="alert">{error}</p>
  if (!lista) return <p className="muted">{t('Cargando…')}</p>
  const actual = lista.find((f) => f.id === abierto)
  const visibles = lista.filter((f) => !filtro || f.estado === filtro)
  const reemplazar = (f) => setLista(lista.map((x) => (x.id === f.id ? f : x)))

  return (
    <>
      <div className="page-head">
        <h1>{t('Feedback')}</h1>
        <p>{t(admin ? 'Comentarios y reportes de todos: responde y cambia su estado.' : 'Cuéntanos qué mejorar o qué falla. Puedes adjuntar imágenes o PDF; los administradores te responden aquí.')}</p>
      </div>

      <div className="feedback-estados" role="group" aria-label={t('Filtrar por estado')}>
        {ESTADOS.map(([k, n]) => (
          <button key={k} className={`fb-estado e-${k}`} aria-pressed={filtro === k} onClick={() => setFiltro(filtro === k ? '' : k)}>
            <b className="mono">{lista.filter((f) => f.estado === k).length}</b><span>{t(n)}</span>
          </button>
        ))}
      </div>

      <div className="feedback">
        <section className="card fb-lista">
          {!admin && <Nuevo user={user} alCrear={(f) => { setLista([f, ...lista]); setAbierto(f.id); avisar(t('Enviado: los administradores ya tienen el aviso.')) }} />}
          {visibles.length ? (
            <ul className="list">
              {visibles.map((f) => (
                <li key={f.id}>
                  <button className="fb-item" aria-current={f.id === abierto ? 'true' : undefined} onClick={() => setAbierto(f.id)}>
                    <span className={`tag fb-tag e-${f.estado}`}>{nombreEstado(f.estado)}</span>
                    <span className="fb-texto">{f.texto}</span>
                    <span className="meta">{admin && `${f.name} · `}{fechaHora(f.at)}{f.mensajes.length > 0 && <> · <Icono nombre="chat" />{f.mensajes.length}</>}</span>
                  </button>
                </li>
              ))}
            </ul>
          ) : <p className="empty">{t(filtro ? 'Nada en este estado.' : 'Todavía no hay comentarios.')}</p>}
        </section>
        {actual ? <Detalle key={actual.id} f={actual} user={user} admin={admin} alCambiar={reemplazar} />
          : <section className="card empty">{t('Elige un comentario para ver la conversación.')}</section>}
      </div>
    </>
  )
}

function Nuevo({ user, alCrear }) {
  const [texto, setTexto] = useState('')
  const [archivos, setArchivos] = useState([])
  const [error, setError] = useState('')
  const [enviando, setEnviando] = useState(false)
  async function enviar(e) {
    e.preventDefault()
    setEnviando(true)
    try {
      alCrear(await api('/api/feedback', { method: 'POST', body: { por: user.no, texto: texto.trim(), adjuntos: archivos } }))
      setTexto('')
      setArchivos([])
    } catch (err) { setError(err.message) } finally { setEnviando(false) }
  }
  return (
    <form className="fb-nuevo" onSubmit={enviar}>
      <label className="field"><span>{t('Nuevo comentario')}</span>
        <textarea rows={3} maxLength={2000} value={texto} onChange={(e) => setTexto(e.target.value)} placeholder={t('¿Qué pasó o qué te gustaría que cambiara?')} />
      </label>
      {error && <p className="error" role="alert">{error}</p>}
      <div className="row between">
        <Adjuntar archivos={archivos} cambiar={setArchivos} error={setError} />
        <button className="btn btn-primary btn-sm" disabled={enviando || texto.trim().length < 3}>{t('Enviar')}</button>
      </div>
    </form>
  )
}

function Detalle({ f, user, admin, alCambiar }) {
  const [texto, setTexto] = useState('')
  const [archivos, setArchivos] = useState([])
  const [error, setError] = useState('')
  const [enviando, setEnviando] = useState(false)
  async function hacer(peticion) {
    setEnviando(true)
    setError('')
    try { alCambiar(await peticion()); return true } catch (err) { setError(err.message) } finally { setEnviando(false) }
  }
  async function responder(e) {
    e.preventDefault()
    const ok = await hacer(() => api(`/api/feedback/${f.id}/mensajes`, { method: 'POST', body: { por: user.no, texto: texto.trim(), adjuntos: archivos } }))
    if (ok) { setTexto(''); setArchivos([]) }
  }
  const cerrado = f.estado === 'cerrado' && !admin
  return (
    <section className="card fb-detalle conversacion-panel">
      <header className="row between" style={{ gap: 12, alignItems: 'flex-start' }}>
        <div>
          <div className="meta">{f.name} · {fechaHora(f.at)}</div>
          <p className="fb-original">{f.texto}</p>
          <Adjuntos lista={f.adjuntos} />
        </div>
        {admin ? (
          <select aria-label={t('Estado')} value={f.estado} disabled={enviando}
            onChange={(e) => hacer(() => api(`/api/feedback/${f.id}`, { method: 'PATCH', body: { por: user.no, estado: e.target.value } }))}>
            {ESTADOS.map(([k, n]) => <option key={k} value={k}>{t(n)}</option>)}
          </select>
        ) : <span className={`tag fb-tag e-${f.estado}`}>{nombreEstado(f.estado)}</span>}
      </header>
      <div className="conv-mensajes">
        {f.mensajes.map((m, i) => (
          <div key={i} className={`conv-msg${m.por === user.no ? ' mio' : ''}`}>
            <Avatar no={m.por} name={m.name} />
            <div className="conv-burbuja">
              <div className="conv-quien"><b>{m.por === user.no ? t('Tú') : m.name}</b> <span className="muted">{fechaHora(m.at)}</span></div>
              {m.texto && <p>{m.texto}</p>}
              <Adjuntos lista={m.adjuntos} />
            </div>
          </div>
        ))}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {cerrado ? <p className="meta">{t('Este comentario ya está cerrado.')}</p> : (
        <form className="conv-escribir" onSubmit={responder}>
          <Adjuntar archivos={archivos} cambiar={setArchivos} error={setError} />
          <textarea aria-label={t('Escribe un comentario')} rows={2} maxLength={2000} value={texto} onChange={(e) => setTexto(e.target.value)} placeholder={t('Escribe un comentario')} />
          <button className="btn btn-primary" disabled={enviando || (!texto.trim() && !archivos.length)}><Icono nombre="flecha" />{t('Enviar')}</button>
        </form>
      )}
    </section>
  )
}
