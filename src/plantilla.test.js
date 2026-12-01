import { test } from 'node:test'
import assert from 'node:assert/strict'
import { filasDeMigracion, filasDePlantilla, leerCsv } from './plantilla.js'

test('plantilla: lee encabezados en español o inglés, ignora filas vacías y marca celdas inválidas', () => {
  const { faltan, filas } = filasDePlantilla([
    ['Número', 'Nombre', 'Correo', 'Puesto', 'Turno', 'Área', 'Encargado'],
    [40001, 'Valeria Ortiz', 'valeria.ortiz@empresa.com', 'Senior', 'a', null, 10001], // números como número
    [null, null, null, null, null, null, null],
    ['40002', 'Tomás Rincón', 'tomas@empresa.com', 'Técnico', 'E', '', '40001'],
    ['40003', 'Lucía Peña', 'lucia@empresa.com', 'Gerente', 'B', '', '40001'],
  ])
  assert.deepEqual(faltan, [])
  assert.deepEqual(filas[0], { renglon: 2, error: null, fila: { no: '40001', name: 'Valeria Ortiz', email: 'valeria.ortiz@empresa.com', role: 'sr', shift: 'A', area: '', boss: '10001' } })
  assert.deepEqual(filas.map((f) => [f.renglon, f.error]), [[2, null], [4, 'Turno inválido: 1, 2, 3 o 4.'], [5, 'Puesto desconocido: usa Técnico, Ing. Jr, Ing. Full o Senior.']])
  assert.equal(filasDePlantilla([['Number', 'Name', 'Email', 'Role', 'Shift', 'Supervisor'], ['40009', 'Ann Lee', 'ann@empresa.com', 'Jr. engineer', 'C', '40001']]).filas[0].fila.role, 'jr')
  assert.equal(filasDePlantilla([['Número', 'Nombre', 'Correo', 'Puesto', 'Turno', 'Encargado'], ['40010', 'Eva Mar', 'eva@empresa.com', 'Técnico', 4, '40001']]).filas[0].fila.shift, 'D') // turno 4
  assert.deepEqual(filasDePlantilla([['Nombre', 'Correo']]).faltan, ['no', 'role', 'shift', 'boss'])
})

test('migrar: lee CSV (coma o punto y coma, comillas) y normaliza fecha, turno, criticidad y estado', () => {
  const hoja = leerCsv('Número;Actividad;Fecha;Turno;Criticidad;Estado\n10482;"Revisar ""bomba"" 2";02/12/2026;2;Alta;Realizada\n\n10490;Inventario;2026-12-03;C;;')
  const { faltan, filas } = filasDeMigracion(hoja)
  assert.deepEqual(faltan, [])
  assert.deepEqual(filas, [
    { para: '10482', texto: 'Revisar "bomba" 2', fecha: '2026-12-02', turno: 'B', criticidad: 'alta', estado: 'done' },
    { para: '10490', texto: 'Inventario', fecha: '2026-12-03', turno: 'C', criticidad: '', estado: '' },
  ])
  assert.deepEqual(filasDeMigracion(leerCsv('Actividad,Fecha\nx,2026-12-02')).faltan, ['para', 'turno'])
  assert.equal(filasDeMigracion([['No', 'Tarea', 'Date', 'Shift'], ['10482', 'X', new Date('2026-12-05T12:00:00Z'), 1]]).filas[0].fecha, '2026-12-05')
})
