/**
 * app.js — Interfaz y lógica de la aplicación.
 *
 * Tres vistas:
 *   • Hoy       → registrar peso / repeticiones / series de cada ejercicio del día.
 *   • Plan      → definir grupos musculares y ejercicios de cada día de la semana.
 *   • Progreso  → gráfica e historial de un ejercicio a lo largo del tiempo.
 *
 * Funcionamiento: los datos llegan "en vivo" desde Firestore (db.js) y se guardan
 * en el objeto `estado`. Cada vez que algo cambia se vuelve a dibujar la vista
 * actual (función pintar). Los clics y envíos de formularios se gestionan con
 * "delegación de eventos": un solo escuchador en #vista que mira data-accion.
 */
import * as DB from "./db.js";
import { dibujarGrafica } from "./grafica.js";

/* ====================================================================== */
/*  Constantes                                                            */
/* ====================================================================== */

const DIAS = [
  { id: "lunes", corto: "Lun", nombre: "Lunes" },
  { id: "martes", corto: "Mar", nombre: "Martes" },
  { id: "miercoles", corto: "Mié", nombre: "Miércoles" },
  { id: "jueves", corto: "Jue", nombre: "Jueves" },
  { id: "viernes", corto: "Vie", nombre: "Viernes" },
  { id: "sabado", corto: "Sáb", nombre: "Sábado" },
  { id: "domingo", corto: "Dom", nombre: "Domingo" },
];

// Sugerencias al añadir un grupo muscular (el usuario puede escribir cualquier otro).
const GRUPOS_SUGERIDOS = [
  "Pecho", "Espalda", "Hombros", "Bíceps", "Tríceps", "Cuádriceps",
  "Femorales", "Glúteos", "Pantorrillas", "Abdomen", "Antebrazos", "Trapecio",
];

// Valores iniciales de un ejercicio que aún no tiene historial.
const POR_DEFECTO = { reps: "8", series: "2" };

/** Duraciones de descanso personalizables (persisten en localStorage). */
let duraciones = (() => {
  try {
    const raw = localStorage.getItem("duraciones");
    if (raw) {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr) && arr.length && arr.every((n) => Number.isFinite(n) && n > 0)) return arr;
    }
  } catch { /* sin localStorage */ }
  return [150, 180];
})();
function guardarDuraciones(arr) {
  try { localStorage.setItem("duraciones", JSON.stringify(arr)); } catch { /* sin localStorage */ }
}

/** Orden personalizado de los grupos en Progreso (claves "g:pecho", etc.). Se sincroniza vía Firestore. */
let ordenProgreso = [];
let ordenEjerciciosProgreso = {};
let modoEdicionProgreso = false;
let migradoOrdenProgreso = false;
/* ====================================================================== */
/*  Utilidades                                                            */
/* ====================================================================== */

const $ = (selector, raiz = document) => raiz.querySelector(selector);

/** Escapa texto del usuario antes de meterlo en HTML (evita inyección de código). */
const esc = (t) => String(t ?? "").replace(/[&<>"']/g, (c) => (
  { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]
));

const nombreDia = (id) => DIAS.find((d) => d.id === id)?.nombre ?? id;

/** Id del día de hoy. Date.getDay() devuelve 0 = domingo, por eso se desplaza. */
function diaDeHoy() {
  return DIAS[(new Date().getDay() + 6) % 7].id;
}

/** Fecha local en formato AAAA-MM-DD (no usamos toISOString porque da la fecha en UTC). */
function fechaISO(fecha = new Date()) {
  const dos = (n) => String(n).padStart(2, "0");
  return `${fecha.getFullYear()}-${dos(fecha.getMonth() + 1)}-${dos(fecha.getDate())}`;
}

function aFecha(iso) {
  const [a, m, d] = iso.split("-").map(Number);
  return new Date(a, m - 1, d);
}
const fechaCorta = (iso) => aFecha(iso).toLocaleDateString("es", { day: "numeric", month: "short" }).replace(".", "");
const fechaLarga = (iso) => aFecha(iso).toLocaleDateString("es", { weekday: "short", day: "numeric", month: "short", year: "numeric" }).replace(/\./g, "");

/** Número sin ceros sobrantes (62.50 → "62.5"). */
const num = (n) => String(Math.round(Number(n) * 100) / 100);

/** Número seguro para mostrar: "—" si el dato falta o no es numérico (registros antiguos o incompletos). */
const dato = (v) => (v == null || v === "" || !Number.isFinite(Number(v)) ? "—" : num(v));

/** Texto de un registro: "60 kg × 8 reps × 3 series". */
const textoRegistro = (r) => `${dato(r.peso)} kg × ${dato(r.reps)} reps × ${dato(r.series)} series`;

/* ====================================================================== */
/*  Estado                                                                */
/* ====================================================================== */

const estado = {
  vista: "hoy",                 // "hoy" | "plan" | "progreso"
  diaHoy: diaDeHoy(),           // día mostrado en la vista Hoy
  diaPlan: diaDeHoy(),          // día mostrado en la vista Plan
  abiertosProg: new Set(),      // desplegables abiertos en Progreso: "g:<grupo>" y "e:<grupo>|<ejercicio>"
  abiertosPlan: new Set(),   // grupos desplegados en Plan: "plan|dia|grupo"
  abiertos: new Set(),          // grupos desplegados en Hoy, como "dia|grupo" (por defecto todos colapsados)
  // Datos que llegan de Firestore:
  planes: {},                   // { lunes: { grupos: [...] }, … }
  ejercicios: [],               // [{ id, dia, grupo, nombre, creado }]
  registros: [],                // [{ id, ejercicioId, fecha, peso, reps, series, ts }]
  listo: { planes: false, ejercicios: false, registros: false },
  // Valores a medio escribir en las tarjetas de "Hoy" (para no perderlos al redibujar):
    borradores: {},
  foco: null,
  // Calculadora de salud:
  salud: {
    modo: "imc",
    peso: "", estatura: "", cintura: "", sexo: "h",
    resultadoIMC: null,
    resultadoMasa: null,
  },
};

let cancelarSuscripciones = [];

/* ----- Consultas sobre los datos ----- */

const ejerciciosDe = (dia, grupo) => estado.ejercicios.filter((e) => e.dia === dia && e.grupo === grupo);
const registrosDe = (ejercicioId) => estado.registros.filter((r) => r.ejercicioId === ejercicioId);
const gruposDe = (dia) => estado.planes[dia]?.grupos ?? [];

/** Agrupa los registros de un ejercicio por fecha → una "sesión" por día entrenado. */
function sesionesDe(registros) {
  const porFecha = new Map();
  for (const r of registros) {
    const s = porFecha.get(r.fecha) ?? { fecha: r.fecha, pesoMax: 0, registros: [] };
    s.pesoMax = Math.max(s.pesoMax, r.peso);
    s.registros.push(r);
    porFecha.set(r.fecha, s);
  }
  return [...porFecha.values()].sort((a, b) => a.fecha.localeCompare(b.fecha));
}

/* ====================================================================== */
/*  Avisos y errores                                                      */
/* ====================================================================== */

let temporizadorAviso;
function aviso(mensaje, tipo = "ok") {
  const t = $("#toast");
  t.textContent = mensaje;
  t.className = `visible ${tipo}`;
  clearTimeout(temporizadorAviso);
  temporizadorAviso = setTimeout(() => { t.className = ""; }, 2400);
}

function alFallar(err) {
  console.error(err);
  aviso(`Error: ${err.code || err.message}`, "error");
}

/**
 * Ejecuta una operación de escritura sin bloquear la pantalla.
 * Firestore actualiza la vista al instante con la copia local y confirma con el servidor
 * después (o cuando vuelva la conexión), así que no hace falta esperar la respuesta.
 */
function tarea(operacion) {
  try { Promise.resolve(operacion()).catch(alFallar); } catch (err) { alFallar(err); }
}

/* ====================================================================== */
/*  Dibujado                                                              */
/* ====================================================================== */

let dibujoPendiente = false;
/** Pide redibujar; agrupa varios cambios seguidos en un solo dibujado. */
function render() {
  if (dibujoPendiente) return;
  dibujoPendiente = true;
  requestAnimationFrame(() => { dibujoPendiente = false; pintar(); });
}

function pintar() {
  document.querySelectorAll(".tabbar [data-vista]").forEach((b) => {
    b.classList.toggle("activa", b.dataset.vista === estado.vista);
  });

  const vista = $("#vista");
  if (!Object.values(estado.listo).every(Boolean)) {
    vista.innerHTML = `<p class="vacio">Cargando tus datos…</p>`;
    return;
  }
  const vistas = { hoy: vistaHoy, plan: vistaPlan, progreso: vistaProgreso, salud: vistaSalud };
  vista.innerHTML = vistas[estado.vista]();

    const fab = $("#btn-editar-progreso");
  if (fab) {
    const enProgreso = estado.vista === "progreso";
    fab.hidden = !enProgreso;
    fab.classList.toggle("activo", modoEdicionProgreso);
    fab.textContent = modoEdicionProgreso ? "✔" : "✎";
  }
  document.body.classList.toggle("modo-edicion-progreso", modoEdicionProgreso && estado.vista === "progreso");

  if (estado.foco) {
    $(estado.foco)?.focus();
    estado.foco = null;
  }
}

/** Mensaje de "no hay nada aquí" con un botón para ir a otra vista. */
function vacio(mensaje, textoBoton, vistaDestino) {
  return `<div class="vacio"><p>${mensaje}</p>
    <button type="button" class="primario" data-accion="ir" data-vista="${vistaDestino}">${textoBoton}</button></div>`;
}

/** Fila de 7 botones (Lun … Dom). */
function selectorDias(activo) {
  const hoy = diaDeHoy();
  return `<div class="dias" role="tablist" aria-label="Día de la semana">${DIAS.map((d) => `
    <button type="button" role="tab" aria-selected="${d.id === activo}"
      class="dia${d.id === activo ? " activo" : ""}${d.id === hoy ? " es-hoy" : ""}"
      data-accion="dia" data-dia="${d.id}" aria-label="${d.nombre}">${d.corto}</button>`).join("")}</div>`;
}

/* ----------------------------- Vista: HOY ---------------------------- */

function vistaHoy() {
  const dia = estado.diaHoy;
  const grupos = gruposDe(dia);

  let html = selectorDias(dia);
  html += `<h2 class="titulo-dia">${nombreDia(dia)}${dia === diaDeHoy() ? ' <span class="etiqueta">hoy</span>' : ""}</h2>`;

  if (!grupos.length) {
    return html + vacio(`No hay plan para el ${nombreDia(dia).toLowerCase()}.`, "Crear plan", "plan");
  }

  // Cada grupo muscular es un desplegable (<details>), colapsado por defecto para que la vista sea corta.
  // Cuáles están abiertos se guarda en estado.abiertos, así que sobreviven a los redibujados (p. ej. al guardar una serie).
  const hoy = fechaISO();
  const esHoy = dia === diaDeHoy();
  for (const grupo of grupos) {
    const lista = ejerciciosDe(dia, grupo);
    const clave = `${dia}|${grupo}`;
    const hechos = lista.filter((e) => registrosDe(e.id).some((r) => r.fecha === hoy)).length;
    const resumen = `${lista.length} ejercicio${lista.length === 1 ? "" : "s"}${esHoy && hechos ? ` · ✔ ${hechos}` : ""}`;
    html += `<details class="grupo" data-clave="${esc(clave)}"${estado.abiertos.has(clave) ? " open" : ""}>
      <summary><span class="grupo-nombre">${esc(grupo)}</span><span class="grupo-info">${resumen}</span></summary>
      <div class="grupo-cuerpo">`;
    html += lista.length
      ? lista.map(tarjetaEjercicio).join("")
      : `<p class="nota">Aún no hay ejercicios para este grupo. Añádelos en la pestaña Plan.</p>`;
    html += `</div></details>`;
  }
  return html;
}

/** Un campo con botones − y + grandes (más cómodo que teclear en el gimnasio). */
function campoNumerico({ nombre, etiqueta, valor, paso, min, decimal }) {
  return `<div class="campo ${nombre}">
    <span class="campo-etq">${etiqueta}</span>
    <div class="stepper">
      <button type="button" data-accion="paso" data-paso="${-paso}" aria-label="Restar ${paso} a ${etiqueta}">−</button>
      <input name="${nombre}" type="number" step="any" min="${min}" inputmode="${decimal ? "decimal" : "numeric"}"
        value="${esc(valor)}" placeholder="0" required aria-label="${etiqueta}">
      <button type="button" data-accion="paso" data-paso="${paso}" aria-label="Sumar ${paso} a ${etiqueta}">+</button>
    </div>
  </div>`;
}

function tarjetaEjercicio(e) {
  const registros = registrosDe(e.id);
  const hoy = fechaISO();
  const ultimo = registros[registros.length - 1];                          // el más reciente (para rellenar los campos)
  const anterior = [...registros].reverse().find((r) => (fechaDeRegistro(r) ?? "9999") < hoy);    // última sesión ANTERIOR a hoy (referencia)
  const deHoy = registros.filter((r) => r.fecha === hoy);
  const borrador = estado.borradores[e.id] ?? {};

  // Prioridad: lo que el usuario estaba escribiendo > último registro > valor por defecto.
  const valor = (campo, defecto) => borrador[campo] ?? (dato(ultimo?.[campo]) !== "—" ? num(ultimo[campo]) : defecto);

  return `
  <form class="ej" data-form="registro" data-ej="${e.id}" autocomplete="off">
    <div class="ej-cab">
      <h4>${esc(e.nombre)}</h4>
      <button type="button" data-accion="ir-progreso" data-id="${e.id}" aria-label="Ver progreso de ${esc(e.nombre)}">📈</button>
    </div>
    <p class="ultima">${anterior ? `Anterior (${fechaCorta(fechaDeRegistro(anterior))}): ${textoRegistro(anterior)}` : "Sin sesiones anteriores"}</p>
    <div class="campos">
      ${campoNumerico({ nombre: "peso", etiqueta: "Peso (kg)", valor: valor("peso", ""), paso: 2.5, min: 0, decimal: true })}
      ${campoNumerico({ nombre: "reps", etiqueta: "Repeticiones", valor: valor("reps", POR_DEFECTO.reps), paso: 1, min: 1 })}
      ${campoNumerico({ nombre: "series", etiqueta: "Series", valor: valor("series", POR_DEFECTO.series), paso: 1, min: 1 })}
    </div>
    <button class="primario grande">Guardar sesión</button>
    ${deHoy.length ? `<ul class="hechos" aria-label="Registrado hoy">${deHoy.map((r) => `
  <li><span>✔ ${textoRegistro(r)}</span>
    <button type="button" data-accion="editar-registro" data-id="${r.id}" aria-label="Editar este registro">✎</button>
    <button type="button" data-accion="borrar-registro" data-id="${r.id}" aria-label="Eliminar este registro">✕</button></li>`).join("")}</ul>` : ""}
  </form>`;
}

/* ----------------------------- Vista: PLAN --------------------------- */

function vistaPlan() {
  const dia = estado.diaPlan;
  const grupos = gruposDe(dia);
  const libres = GRUPOS_SUGERIDOS.filter((g) => !grupos.includes(g));

  let html = selectorDias(dia);

  html += `<section class="tarjeta">
    <h2>Grupos musculares del ${nombreDia(dia).toLowerCase()}</h2>
    ${grupos.length ? `<div class="chips">${grupos.map((g) => `
      <span class="chip">${esc(g)}
        <button type="button" data-accion="quitar-grupo" data-grupo="${esc(g)}" aria-label="Quitar ${esc(g)}">✕</button></span>`).join("")}</div>`
      : `<p class="nota">Aún no hay grupos. Añade el primero (por ejemplo, Pecho).</p>`}
    <form class="fila" data-form="grupo" autocomplete="off">
      <input name="grupo" list="lista-grupos" placeholder="Añadir grupo muscular" maxlength="40" required aria-label="Nuevo grupo muscular">
      <datalist id="lista-grupos">${libres.map((g) => `<option value="${esc(g)}"></option>`).join("")}</datalist>
      <button class="primario">Añadir</button>
    </form>
  </section>`;

    for (const grupo of grupos) {
    const lista = ejerciciosDe(dia, grupo);
    const clave = `plan|${dia}|${grupo}`;
    html += `<details class="grupo" data-plan-grupo data-clave="${esc(clave)}"${estado.abiertosPlan.has(clave) ? " open" : ""}>
      <summary>
        <span class="grupo-nombre">${esc(grupo)}</span>
        <span class="grupo-info">${lista.length} ejercicio${lista.length === 1 ? "" : "s"}</span>
      </summary>
      <div class="grupo-cuerpo">
        ${lista.length ? `<ul class="lista">${lista.map((e) => `
          <li class="fila-ej"><span class="nombre">${esc(e.nombre)}${e.meta != null ? ` <span class="meta-tag">🎯 ${num(e.meta)} kg</span>` : ""}</span>
            <button type="button" class="icono" data-accion="editar-ejercicio" data-id="${e.id}" aria-label="Editar ${esc(e.nombre)}">✎</button>
            <button type="button" class="icono peligro" data-accion="borrar-ejercicio" data-id="${e.id}" aria-label="Eliminar ${esc(e.nombre)}">🗑</button></li>`).join("")}</ul>`
          : `<p class="nota">Sin ejercicios todavía.</p>`}
        <form class="fila" data-form="ejercicio" data-grupo="${esc(grupo)}" autocomplete="off">
          <input name="nombre" placeholder="Nuevo ejercicio (ej. Press banca)" maxlength="60" required aria-label="Nuevo ejercicio de ${esc(grupo)}">
          <button class="primario" aria-label="Añadir ejercicio">+</button>
        </form>
      </div>
    </details>`;
  }
  return html;
}

/* --------------------------- Vista: PROGRESO -------------------------
   Estructura: GRUPO MUSCULAR (acordeón) → EJERCICIO (acordeón) → gráfica e historial.
   No se separa por día: si el mismo ejercicio (mismo grupo y mismo nombre) está en varios
   días de la semana, sus registros se consolidan en una sola fila.
   Métrica: peso máximo de cada sesión. Avance = peso actual − peso inicial (kg y %).
   Los datos antiguos o incompletos de Firestore se ignoran/sustituyen sin romper la vista. */

/** Texto sin mayúsculas ni tildes, para tratar "Tríceps" y "triceps" como el mismo grupo. */
const normalizar = (t) => String(t ?? "").trim().toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Etiquetas seguras: un ejercicio sin grupo o sin nombre no rompe nada. */
const etiquetaGrupo = (e) => String(e.grupo ?? "").trim() || "Sin grupo";
const etiquetaNombre = (e) => String(e.nombre ?? "").trim() || "Sin nombre";
const claveGrupo = (e) => `g:${normalizar(etiquetaGrupo(e))}`;
const claveEjercicio = (e) => `e:${normalizar(etiquetaGrupo(e))}|${normalizar(etiquetaNombre(e))}`;

/** Fecha AAAA-MM-DD de un registro; si falta o es inválida usa el sello de tiempo `ts`; si no hay ninguna → null. */
function fechaDeRegistro(r) {
  if (typeof r.fecha === "string" && /^\d{4}-\d{2}-\d{2}$/.test(r.fecha)) return r.fecha;
  return Number.isFinite(r.ts) ? fechaISO(new Date(r.ts)) : null;
}

/** Registros utilizables de un conjunto de ejercicios: con peso numérico ≥ 0 y fecha válida. El resto se descarta. */
function registrosValidos(ids) {
  const salida = [];
  for (const r of estado.registros) {
    if (!ids.has(r.ejercicioId)) continue;
    const peso = Number(r.peso);
    const fecha = fechaDeRegistro(r);
    if (r.peso == null || r.peso === "" || !Number.isFinite(peso) || peso < 0 || !fecha) continue;
    salida.push({ ...r, peso, fecha });
  }
  return salida;
}

/** Agrupa todos los ejercicios por grupo muscular (ignorando el día) y consolida los repetidos. */
function gruposProgreso() {
  const grupos = new Map(); // clave de grupo → { clave, etiqueta, ejercicios: Map(clave → { clave, nombre, ids }) }
  for (const e of estado.ejercicios) {
    const gClave = claveGrupo(e);
    const g = grupos.get(gClave) ?? { clave: gClave, etiqueta: etiquetaGrupo(e), ejercicios: new Map() };
    const eClave = claveEjercicio(e);
    const ex = g.ejercicios.get(eClave) ?? { clave: eClave, nombre: etiquetaNombre(e), ids: new Set() };
    ex.ids.add(e.id);
    g.ejercicios.set(eClave, ex);
    grupos.set(gClave, g);
  }
    const lista = [...grupos.values()].sort((a, b) => a.etiqueta.localeCompare(b.etiqueta, "es"));
  if (ordenProgreso.length) {
    const idx = new Map(ordenProgreso.map((k, i) => [k, i]));
    lista.sort((a, b) => {
      const ia = idx.has(a.clave) ? idx.get(a.clave) : Infinity;
      const ib = idx.has(b.clave) ? idx.get(b.clave) : Infinity;
      if (ia !== ib) return ia - ib;
      return a.etiqueta.localeCompare(b.etiqueta, "es");
    });
  }
  return lista;
}

/** Devuelve los ejercicios de un grupo aplicando el orden guardado. */
function ordenarEjerciciosDeGrupo(g) {
  const lista = [...g.ejercicios.values()].sort((a, b) => a.nombre.localeCompare(b.nombre, "es"));
  const orden = ordenEjerciciosProgreso[g.clave];
  if (Array.isArray(orden) && orden.length) {
    const idx = new Map(orden.map((k, i) => [k, i]));
    lista.sort((a, b) => {
      const ia = idx.has(a.clave) ? idx.get(a.clave) : Infinity;
      const ib = idx.has(b.clave) ? idx.get(b.clave) : Infinity;
      if (ia !== ib) return ia - ib;
      return a.nombre.localeCompare(b.nombre, "es");
    });
  }
  return lista;
}

function vistaProgreso() {
  const grupos = gruposProgreso();
  if (!grupos.length) {
    return vacio("Cuando crees ejercicios y registres sesiones, verás aquí tu progresión.", "Ir al plan", "plan");
  }
  const barra = modoEdicionProgreso
    ? `<div class="orden-barra">
        <span>Edición: desliza ↑↓ para ordenar · ←→ sobre un ejercicio para borrar sus registros</span>
        <button type="button" class="primario chico" data-accion="orden-listo">Listo</button>
      </div>`
    : "";
  return barra
    + `<p class="nota">Peso máximo de cada sesión. Avance = peso actual − peso inicial.</p>`
    + grupos.map(htmlGrupoProgreso).join("");
}

/* ----------------------------- Vista: SALUD -------------------------- */

function vistaSalud() {
  const s = estado.salud;
  const modo = s.modo;
  const res = modo === "imc" ? s.resultadoIMC : s.resultadoMasa;

  let html = `<section class="tarjeta">
    <h2>Salud</h2>
    <div class="salud-info">
      <p>El <b>IMC</b> relaciona tu peso con tu estatura. Es un indicador general, pero no distingue entre músculo y grasa.</p>
      <p>La <b>masa relativa</b> estima tu porcentaje de grasa corporal a partir de la estatura y la circunferencia de la cintura. Refleja mejor la composición corporal si entrenas fuerza.</p>
    </div>
    <div class="salud-tabs" role="tablist" aria-label="Tipo de cálculo">
      <button type="button" role="tab" aria-selected="${modo === "imc"}" class="salud-tab${modo === "imc" ? " activo" : ""}" data-accion="salud-modo" data-modo="imc">Calcular IMC</button>
      <button type="button" role="tab" aria-selected="${modo === "masa"}" class="salud-tab${modo === "masa" ? " activo" : ""}" data-accion="salud-modo" data-modo="masa">Calcular masa relativa</button>
    </div>`;

  if (modo === "imc") {
    html += `<form class="salud-form" data-form="salud-imc" autocomplete="off">
      <label>Peso (kg)
        <input name="peso" type="number" step="any" min="0" inputmode="decimal" value="${esc(s.peso)}" required>
      </label>
      <label>Estatura (cm)
        <input name="estatura" type="number" step="any" min="0" inputmode="decimal" value="${esc(s.estatura)}" required>
      </label>
      <button class="primario grande">Calcular IMC</button>
    </form>`;
  } else {
    html += `<form class="salud-form" data-form="salud-masa" autocomplete="off">
      <label>Estatura (cm)
        <input name="estatura" type="number" step="any" min="0" inputmode="decimal" value="${esc(s.estatura)}" required>
      </label>
      <label>Cintura (cm)
        <input name="cintura" type="number" step="any" min="0" inputmode="decimal" value="${esc(s.cintura)}" required>
      </label>
      <label>Sexo
        <select name="sexo">
          <option value="h"${s.sexo === "h" ? " selected" : ""}>Hombre</option>
          <option value="m"${s.sexo === "m" ? " selected" : ""}>Mujer</option>
        </select>
      </label>
      <button class="primario grande">Calcular masa relativa</button>
    </form>`;
  }

  if (res) {
    html += `<div class="salud-resultado" role="status">
      <div class="etiqueta">${res.titulo}</div>
      <div class="valor">${res.valor}${res.unidad}</div>
      <div class="rango">${res.rango}</div>
    </div>`;
  }

  html += `</section>`;
  return html;
}

function calcularIMC(datos) {
  const peso = parseFloat(datos.get("peso"));
  const estaturaCm = parseFloat(datos.get("estatura"));
  if (!(peso > 0) || !(estaturaCm > 0)) return aviso("Revisa los datos", "error");
  const estatura = estaturaCm / 100; // cm → m
  const imc = peso / (estatura * estatura);
  const rango = imc < 18.5 ? "Bajo peso"
    : imc < 25 ? "Peso normal"
    : imc < 30 ? "Sobrepeso"
    : "Obesidad";
  estado.salud.resultadoIMC = { titulo: "IMC", valor: imc.toFixed(1), unidad: "", rango };
  render();
}

function calcularMasa(datos) {
  const estatura = parseFloat(datos.get("estatura"));
  const cintura = parseFloat(datos.get("cintura"));
  const sexo = datos.get("sexo") === "m" ? "m" : "h";
  if (!(estatura > 0) || !(cintura > 0)) return aviso("Revisa los datos", "error");
  // Fórmula Relative Fat Mass (Woolcott & Bergman, 2018), altura y cintura en cm.
  const base = sexo === "m" ? 76 : 64;
  const rfm = base - (20 * estatura / cintura);
  if (!(rfm > 0) || rfm >= 100) return aviso("Los valores no son razonables", "error");
  const rango = sexo === "m"
    ? (rfm < 21 ? "Bajo" : rfm <= 31 ? "Normal" : "Alto")
    : (rfm < 14 ? "Bajo" : rfm <= 24 ? "Normal" : "Alto");
  estado.salud.resultadoMasa = { titulo: "Masa relativa", valor: rfm.toFixed(1), unidad: "%", rango };
  render();
}

function htmlGrupoProgreso(g) {
  const lista = ordenarEjerciciosDeGrupo(g);
  const botonesOrden = modoEdicionProgreso
    ? `<span class="orden-botones">
        <button type="button" class="icono" data-accion="mover-grupo" data-grupo="${esc(g.clave)}" data-dir="-1" aria-label="Subir ${esc(g.etiqueta)}">▲</button>
        <button type="button" class="icono" data-accion="mover-grupo" data-grupo="${esc(g.clave)}" data-dir="1" aria-label="Bajar ${esc(g.etiqueta)}">▼</button>
      </span>`
    : "";
  return `<details class="grupo" data-prog="1" data-clave="${esc(g.clave)}"${estado.abiertosProg.has(g.clave) ? " open" : ""}>
    <summary><span class="grupo-nombre">${esc(g.etiqueta)}</span>
      <span class="grupo-info">${lista.length} ejercicio${lista.length === 1 ? "" : "s"}</span>${botonesOrden}</summary>
    <div class="grupo-cuerpo">${lista.map((ex) => htmlEjercicioProgreso(ex, g.clave)).join("")}</div>
  </details>`;
}

function htmlEjercicioProgreso(ex, grupoClave = "") {
  const botonesOrden = modoEdicionProgreso && grupoClave
    ? `<span class="orden-botones">
        <button type="button" class="icono" data-accion="mover-ejercicio" data-grupo="${esc(grupoClave)}" data-ejercicio="${esc(ex.clave)}" data-dir="-1" aria-label="Subir ${esc(ex.nombre)}">▲</button>
        <button type="button" class="icono" data-accion="mover-ejercicio" data-grupo="${esc(grupoClave)}" data-ejercicio="${esc(ex.clave)}" data-dir="1" aria-label="Bajar ${esc(ex.nombre)}">▼</button>
      </span>`
    : "";

  const sesiones = sesionesDe(registrosValidos(ex.ids));
  if (!sesiones.length) {
    return `<details class="ej-prog" data-prog="1" data-clave="${esc(ex.clave)}" data-grupo="${esc(grupoClave)}"${estado.abiertosProg.has(ex.clave) ? " open" : ""}>
      <summary><span class="ep-txt">
        <span class="ep-linea"><span class="ep-nombre">${esc(ex.nombre)}</span></span>
        <span class="ep-sub">Sin registros todavía</span>
      </span>${botonesOrden}</summary>
      <div class="ep-cuerpo"><p class="nota">Aún no hay registros para este ejercicio.</p></div>
    </details>`;
  }

  const inicial = sesiones[0].pesoMax;
  const actual = sesiones[sesiones.length - 1].pesoMax;
  const maximo = Math.max(...sesiones.map((s) => s.pesoMax));
  const dif = actual - inicial;
  const pct = inicial > 0 ? ` · ${dif > 0 ? "+" : ""}${Math.round((dif / inicial) * 100)} %` : "";
  const clase = dif > 0 ? "sube" : dif < 0 ? "baja" : "";
  const delta = sesiones.length < 2 ? "1ª sesión" : `${dif > 0 ? "+" : ""}${num(dif)} kg${pct}`;
  const n = sesiones.length;

  let meta = null;
  for (const id of ex.ids) {
    const exDoc = estado.ejercicios.find((x) => x.id === id);
    if (exDoc?.meta != null && Number.isFinite(Number(exDoc.meta))) { meta = Number(exDoc.meta); break; }
  }
  const metaPct = meta > 0 ? Math.min(100, Math.round((actual / meta) * 100)) : 0;
  const metaSub = meta != null ? ` · meta ${num(meta)} kg (${metaPct}%)` : "";

  return `<details class="ej-prog" data-prog="1" data-clave="${esc(ex.clave)}" data-grupo="${esc(grupoClave)}"${estado.abiertosProg.has(ex.clave) ? " open" : ""}>
    <summary><span class="ep-txt">
      <span class="ep-linea"><span class="ep-nombre">${esc(ex.nombre)}</span><b class="ep-delta ${clase}">${delta}</b></span>
      <span class="ep-sub">${num(inicial)} → ${num(actual)} kg · máx. ${num(maximo)} kg · ${n} ${n === 1 ? "sesión" : "sesiones"}${metaSub}</span>
    </span>${botonesOrden}</summary>
    <div class="ep-cuerpo">
      <div class="stats">
        <div class="stat"><b>${num(inicial)}</b><span>Inicial (kg)</span></div>
        <div class="stat"><b>${num(actual)}</b><span>Actual (kg)</span></div>
        <div class="stat"><b>${num(maximo)}</b><span>Máximo (kg)</span></div>
      </div>
      ${meta != null ? `<div class="meta-barra" aria-label="Progreso hacia la meta"><span style="width:${metaPct}%"></span></div>` : ""}
      <div class="grafica">${dibujarGrafica(sesiones.slice(-40).map((s) => ({ x: fechaCorta(s.fecha), y: s.pesoMax })), "kg")}</div>
      ${[...sesiones].reverse().map((s) => `
      <div class="sesion"><h4>${fechaLarga(s.fecha)}</h4><ul>${s.registros.map((r) => `
        <li><span>${textoRegistro(r)}</span>
          <button type="button" data-accion="editar-registro" data-id="${esc(r.id)}" aria-label="Editar este registro">✎</button>
          <button type="button" data-accion="borrar-registro" data-id="${esc(r.id)}" aria-label="Eliminar este registro">✕</button></li>`).join("")}</ul></div>`).join("")}
    </div>
  </details>`;
}

/** Botón 📈 de una tarjeta de Hoy: abre en Progreso el grupo y el ejercicio correspondientes y se coloca sobre él. */
function abrirEnProgreso(id) {
  const e = estado.ejercicios.find((x) => x.id === id);
  if (!e) return;
  estado.abiertosProg.add(claveGrupo(e));
  estado.abiertosProg.add(claveEjercicio(e));
  estado.foco = `details[data-clave="${claveEjercicio(e).replace(/["\\]/g, "\\$&")}"] > summary`;
}

/* ====================================================================== */
/*  Eventos                                                               */
/* ====================================================================== */

const vista = $("#vista");
const modal = $("#modal");

/* ----- Clics (botones con data-accion) ----- */
vista.addEventListener("click", (ev) => {
  const boton = ev.target.closest("[data-accion]");
  if (!boton) return;
  const d = boton.dataset;

  switch (d.accion) {
    case "dia": // elegir día en Hoy o en Plan
      estado[estado.vista === "plan" ? "diaPlan" : "diaHoy"] = d.dia;
      render();
      break;

    case "ir": // botón "Crear plan" / "Ir al plan"
      if (d.vista === "plan") estado.diaPlan = estado.diaHoy;
      irA(d.vista);
      break;

    case "ir-progreso": // icono 📈 de una tarjeta de Hoy
      abrirEnProgreso(d.id);
      irA("progreso");
      break;

    case "paso": { // botones − y +
      const campo = boton.closest(".stepper").querySelector("input");
      const min = parseFloat(campo.min) || 0;
      const nuevo = (parseFloat(campo.value) || 0) + parseFloat(d.paso);
      campo.value = Math.max(min, Math.round(nuevo * 100) / 100);
      recordarBorrador(campo);
      break;
    }

    case "borrar-registro":
      if (confirm("¿Eliminar este registro?")) tarea(() => DB.eliminarRegistro(d.id));
      break;

    case "quitar-grupo": quitarGrupo(d.grupo); break;
    case "editar-ejercicio": abrirEditor(d.id); break;
    case "borrar-ejercicio": borrarEjercicio(d.id); break;
    case "editar-registro": abrirEditorRegistro(d.id); break;
    case "salud-modo": estado.salud.modo = d.modo; render(); break;

    case "mover-grupo":
      ev.preventDefault();
      ev.stopPropagation();
      moverGrupoProgreso(d.grupo, Number(d.dir));
      break;

    case "mover-ejercicio":
      ev.preventDefault();
      ev.stopPropagation();
      moverEjercicioProgreso(d.grupo, d.ejercicio, Number(d.dir));
      break;

    case "orden-listo":
      modoEdicionProgreso = false;
      render();
      break;
  }
});

function moverGrupoProgreso(clave, dir) {
  const actuales = gruposProgreso().map((g) => g.clave);
  const i = actuales.indexOf(clave);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= actuales.length) return;
  [actuales[i], actuales[j]] = [actuales[j], actuales[i]];
  ordenProgreso = actuales;
  tarea(() => DB.guardarOrdenProgreso(actuales));
  render();
}


function moverEjercicioProgreso(grupoClave, ejercicioClave, dir) {
  const g = gruposProgreso().find((x) => x.clave === grupoClave);
  if (!g) return;

  const actuales = ordenarEjerciciosDeGrupo(g).map((ex) => ex.clave);
  const i = actuales.indexOf(ejercicioClave);
  const j = i + dir;
  if (i < 0 || j < 0 || j >= actuales.length) return;

  [actuales[i], actuales[j]] = [actuales[j], actuales[i]];
  ordenEjerciciosProgreso = { ...ordenEjerciciosProgreso, [grupoClave]: actuales };
  tarea(() => DB.guardarOrdenEjerciciosProgreso(ordenEjerciciosProgreso));
  render();
  aviso("Orden actualizado");
}

function confirmarBorrarRegistrosEjercicio(grupoClave, ejercicioClave) {
  const g = gruposProgreso().find((x) => x.clave === grupoClave);
  const ex = g?.ejercicios.get(ejercicioClave);
  if (!g || !ex) return;

  const regs = [...ex.ids].flatMap((id) => registrosDe(id));
  if (!regs.length) return aviso("No hay registros para borrar", "error");

  const texto = `¿Borrar todos los registros de «${ex.nombre}»? Se eliminarán ${regs.length} registro(s) y su progreso volverá a cero. El ejercicio se mantiene en tu plan.`;
  if (!confirm(texto)) return;

  regs.forEach((r) => tarea(() => DB.eliminarRegistro(r.id)));
  aviso("Registros eliminados");
}

/* Gestos en Progreso (solo en modo edición):
   - deslizar ↑/↓ sobre un grupo o ejercicio → moverlo una posición.
   - deslizar ←/→ sobre un ejercicio → borrar todos sus registros (con confirmación). */
let gestoProgreso = null;
let suprimirClickProgreso = false;

vista.addEventListener("pointerdown", (ev) => {
  if (estado.vista !== "progreso" || !modoEdicionProgreso) return;
  if (ev.target.closest("button")) return;

  const ejSummary = ev.target.closest("details.ej-prog[data-prog] > summary");
  const grpSummary = ejSummary ? null : ev.target.closest("details.grupo[data-prog] > summary");
  const summary = ejSummary || grpSummary;
  if (!summary) return;

  const det = summary.closest("details");
  gestoProgreso = {
    tipo: ejSummary ? "ejercicio" : "grupo",
    clave: det.dataset.clave,
    grupoClave: ejSummary ? det.dataset.grupo : null,
    x: ev.clientX,
    y: ev.clientY,
  };
  try { summary.setPointerCapture(ev.pointerId); } catch { /* ignore */ }
});

vista.addEventListener("pointerup", (ev) => {
  if (!gestoProgreso) return;
  const { tipo, clave, grupoClave, x, y } = gestoProgreso;
  gestoProgreso = null;
  const dx = ev.clientX - x;
  const dy = ev.clientY - y;
  const marcarSuprimir = () => {
    suprimirClickProgreso = true;
    setTimeout(() => { suprimirClickProgreso = false; }, 300);
  };

  if (tipo === "ejercicio") {
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) >= 60) {
      marcarSuprimir();
      confirmarBorrarRegistrosEjercicio(grupoClave, clave);
    } else if (Math.abs(dy) >= 40) {
      marcarSuprimir();
      moverEjercicioProgreso(grupoClave, clave, dy < 0 ? -1 : 1);
    }
  } else if (tipo === "grupo") {
    if (Math.abs(dx) > Math.abs(dy) && Math.abs(dx) >= 60) {
      return; // horizontal sobre un grupo: sin acción
    }
    if (Math.abs(dy) >= 40) {
      marcarSuprimir();
      moverGrupoProgreso(clave, dy < 0 ? -1 : 1);
    }
  }
});

vista.addEventListener("pointercancel", () => { gestoProgreso = null; });

/* Evita que al soltar tras un gesto se despliegue/colapse el grupo o ejercicio */
vista.addEventListener("click", (ev) => {
  if (suprimirClickProgreso && ev.target.closest("details[data-prog] > summary")) {
    ev.preventDefault();
    ev.stopPropagation();
  }
}, true);

vista.addEventListener("pointerdown", (ev) => {
  if (estado.vista !== "progreso") return;
  if (ev.target.closest("button")) return;

  const ejSummary = ev.target.closest("details.ej-prog[data-prog] > summary");
  const grpSummary = ejSummary ? null : ev.target.closest("details.grupo[data-prog] > summary");
  const summary = ejSummary || grpSummary;
  if (!summary) return;

  objetivoPulsacion = summary;
  tipoPulsacion = ejSummary ? "ejercicio" : "grupo";
  inicioPulsacion = { x: ev.clientX, y: ev.clientY };
  clearTimeout(timerPulsacion);

  timerPulsacion = setTimeout(() => {
    if (!objetivoPulsacion) return;
    suprimirClickProgreso = true;

    if (tipoPulsacion === "ejercicio") {
      const det = objetivoPulsacion.closest("details.ej-prog");
      abrirAccionesEjercicio(det.dataset.grupo, det.dataset.clave);
      aviso("Opciones del ejercicio");
    } else {
      modoOrdenProgreso = !modoOrdenProgreso;
      render();
      aviso(modoOrdenProgreso ? "Modo orden activado: usa ▲▼" : "Modo orden desactivado");
    }

    objetivoPulsacion = null;
    tipoPulsacion = null;
    setTimeout(() => { suprimirClickProgreso = false; }, 400);
  }, 5000);
});

const cancelarPulsacion = () => {
  clearTimeout(timerPulsacion);
  timerPulsacion = null;
  objetivoPulsacion = null;
  tipoPulsacion = null;
  inicioPulsacion = null;
};

vista.addEventListener("pointerup", cancelarPulsacion);
vista.addEventListener("pointercancel", cancelarPulsacion);
vista.addEventListener("pointermove", (ev) => {
  if (!objetivoPulsacion || !inicioPulsacion) return;
  if (Math.hypot(ev.clientX - inicioPulsacion.x, ev.clientY - inicioPulsacion.y) > 10) {
    cancelarPulsacion();
  }
});

/* Evita que al soltar tras la pulsación larga se despliegue/colapse el grupo o ejercicio */
vista.addEventListener("click", (ev) => {
  if (suprimirClickProgreso && ev.target.closest("details[data-prog] > summary")) {
    ev.preventDefault();
    ev.stopPropagation();
  }
}, true);

/* ----- Formularios ----- */
vista.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const form = ev.target.closest("form[data-form]");
  if (!form) return;
  const datos = new FormData(form);

  switch (form.dataset.form) {
    case "registro": guardarRegistro(form.dataset.ej, datos); break;
    case "grupo": anadirGrupo(String(datos.get("grupo"))); break;
    case "ejercicio": anadirEjercicio(form.dataset.grupo, String(datos.get("nombre"))); break;
    case "salud-imc": calcularIMC(datos); break;
    case "salud-masa": calcularMasa(datos); break;
  }
});

/* ----- Guardar lo que se va escribiendo (para no perderlo si la vista se redibuja) ----- */
vista.addEventListener("input", (ev) => recordarBorrador(ev.target));

/* ----- Recordar qué grupos de "Hoy" están desplegados.
   El evento "toggle" no burbujea, por eso se escucha en la fase de captura (true). ----- */
vista.addEventListener("toggle", (ev) => {
  const el = ev.target;
    const conjunto = el.matches?.("details[data-prog]") ? estado.abiertosProg
    : el.matches?.("details[data-plan-grupo]") ? estado.abiertosPlan
    : el.matches?.("details.grupo") ? estado.abiertos
    : null;
  if (!conjunto) return;
  if (el.open) conjunto.add(el.dataset.clave);
  else conjunto.delete(el.dataset.clave);
}, true);

function recordarBorrador(campo) {
  const tarjeta = campo.closest("[data-ej]");
  if (tarjeta && campo.name) {
    (estado.borradores[tarjeta.dataset.ej] ??= {})[campo.name] = campo.value;
    return;
  }
  if (campo.closest(".salud-form") && campo.name) {
    estado.salud[campo.name] = campo.value;
  }
}

/* ----- Al tocar un campo numérico, se selecciona su contenido para sobrescribir rápido ----- */
vista.addEventListener("focusin", (ev) => {
  if (ev.target.matches('input[type="number"]')) ev.target.select();
});

/* ----- Ventana de edición ----- */
modal.addEventListener("click", (ev) => {
  if (ev.target === modal || ev.target.closest("[data-accion='cerrar-modal']")) {
    modal.close();
  }
});

modal.addEventListener("submit", (ev) => {
  ev.preventDefault();
  const form = ev.target;
  const datos = new FormData(form);
  const tipo = form.dataset.form;

  if (tipo === "editar-ejercicio") {
    const id = form.dataset.ej;
    const nombre = String(datos.get("nombre")).trim();
    if (!nombre) return;
    const grupo = String(datos.get("grupo"));
    const metaRaw = String(datos.get("meta") ?? "").trim();
    let meta = null;
    if (metaRaw !== "") {
      meta = parseFloat(metaRaw);
      if (!(meta > 0)) return aviso("Meta inválida", "error");
    }
    const original = estado.ejercicios.find((x) => x.id === id);
    tarea(async () => {
      await DB.editarEjercicio(id, { nombre, grupo, meta });
      // Si el nombre/grupo no cambió, propagamos la meta a los ejercicios consolidados con la misma clave.
      if (original && original.grupo === grupo && original.nombre === nombre) {
        const key = `${normalizar(grupo)}|${normalizar(nombre)}`;
        for (const e of estado.ejercicios) {
          if (e.id === id) continue;
          if (`${normalizar(e.grupo)}|${normalizar(e.nombre)}` === key) {
            await DB.editarEjercicio(e.id, { meta });
          }
        }
      }
    });
  } else if (tipo === "editar-registro") {
    const peso = parseFloat(datos.get("peso"));
    const reps = parseInt(datos.get("reps"), 10);
    const series = parseInt(datos.get("series"), 10);
    if (!(peso >= 0) || !(reps >= 1) || !(series >= 1)) return aviso("Revisa los valores", "error");
    tarea(() => DB.editarRegistro(form.dataset.reg, { peso, reps, series }));
  } else if (tipo === "editar-duraciones") {
    const d1Min = parseFloat(datos.get("d1"));
    const d2Raw = String(datos.get("d2") ?? "").trim();
    const d2Min = d2Raw === "" ? null : parseFloat(d2Raw);
    const mins = [d1Min, d2Min].filter((n) => n != null && Number.isFinite(n) && n > 0);
    if (!mins.length) return aviso("Indica al menos una duración", "error");
    const arr = mins.map((m) => Math.round(m * 60));
    duraciones = arr;
    guardarDuraciones(arr);
    if (!duraciones.includes(temporizador.ultima)) temporizador.ultima = duraciones[0];
    pintarTemporizador();
  }

  modal.close();
});

/* ====================================================================== */
/*  Acciones                                                              */
/* ====================================================================== */

function irA(destino) {
    if (destino !== "progreso") modoEdicionProgreso = false;
  estado.vista = destino;
  render();
  window.scrollTo({ top: 0 });
}

function guardarRegistro(ejercicioId, datos) {
  const peso = parseFloat(datos.get("peso"));
  const reps = parseInt(datos.get("reps"), 10);
  const series = parseInt(datos.get("series"), 10);

  if (!(peso >= 0)) return aviso("Indica el peso (puede ser 0)", "error");
  if (!(reps >= 1) || !(series >= 1)) return aviso("Repeticiones y series deben ser al menos 1", "error");

  tarea(() => DB.crearRegistro({ ejercicioId, fecha: fechaISO(), peso, reps, series }));
  // Dejamos los valores en la tarjeta: la próxima sesión casi siempre parte de ellos.
  estado.borradores[ejercicioId] = { peso: num(peso), reps: String(reps), series: String(series) };
  aviso("Guardado ✔");
  //ofrecerTemporizador(); // tras cada serie: ¿60 o 90 s de descanso?
}

/** Primera letra en mayúscula: "pecho" → "Pecho". */
const capitalizar = (t) => t.charAt(0).toUpperCase() + t.slice(1);

function anadirGrupo(texto) {
  const nombre = capitalizar(texto.trim());
  if (!nombre) return;
  const dia = estado.diaPlan;
  const grupos = gruposDe(dia);
  if (grupos.some((g) => g.toLowerCase() === nombre.toLowerCase())) {
    return aviso("Ese grupo ya está en este día", "error");
  }
  tarea(() => DB.guardarPlan(dia, [...grupos, nombre]));
  estado.foco = 'input[name="grupo"]'; // para poder seguir añadiendo
}

function quitarGrupo(grupo) {
  const dia = estado.diaPlan;
  const ejercicios = ejerciciosDe(dia, grupo);
  if (ejercicios.length && !confirm(
    `Quitar «${grupo}» también elimina sus ${ejercicios.length} ejercicio(s) y todo su historial. ¿Continuar?`,
  )) return;

  ejercicios.forEach((e) => tarea(() => DB.eliminarEjercicio(e.id)));
  tarea(() => DB.guardarPlan(dia, gruposDe(dia).filter((g) => g !== grupo)));
}

function anadirEjercicio(grupo, texto) {
  const nombre = capitalizar(texto.trim());
  if (!nombre) return;
  const dia = estado.diaPlan;
  if (ejerciciosDe(dia, grupo).some((e) => e.nombre.toLowerCase() === nombre.toLowerCase())) {
    return aviso("Ese ejercicio ya existe en este grupo", "error");
  }
  tarea(() => DB.crearEjercicio({ dia, grupo, nombre }));
  // Dejamos el cursor en el mismo campo para añadir varios seguidos.
  estado.foco = `form[data-form="ejercicio"][data-grupo="${grupo.replace(/["\\]/g, "\\$&")}"] input`;
}

function borrarEjercicio(id) {
  const e = estado.ejercicios.find((x) => x.id === id);
  if (!e) return;
  const n = registrosDe(id).length;
  const aviso2 = n ? ` Se borrarán también sus ${n} registro(s) de historial.` : "";
  if (confirm(`¿Eliminar «${e.nombre}»?${aviso2}`)) tarea(() => DB.eliminarEjercicio(id));
}

function abrirEditor(id) {
  const e = estado.ejercicios.find((x) => x.id === id);
  if (!e) return;
  const grupos = gruposDe(e.dia).includes(e.grupo) ? gruposDe(e.dia) : [...gruposDe(e.dia), e.grupo];
  modal.innerHTML = `
    <form class="modal-form" data-ej="${e.id}">
      <h3>Editar ejercicio</h3>
      <label>Nombre<input name="nombre" value="${esc(e.nombre)}" maxlength="60" required></label>
      <label>Grupo muscular<select name="grupo">${grupos.map((g) =>
        `<option value="${esc(g)}"${g === e.grupo ? " selected" : ""}>${esc(g)}</option>`).join("")}</select></label>
      <div class="fila-botones">
        <button type="button" class="sec" data-accion="cerrar-modal">Cancelar</button>
        <button class="primario">Guardar</button>
      </div>
    </form>`;
  modal.showModal();
}

function abrirEditorRegistro(id) {
  const r = estado.registros.find((x) => x.id === id);
  if (!r) return;
  modal.innerHTML = `
    <form class="modal-form" data-form="editar-registro" data-reg="${esc(id)}">
      <h3>Editar registro</h3>
      <label>Peso (kg)<input name="peso" type="number" step="any" min="0" value="${esc(r.peso)}" required></label>
      <label>Repeticiones<input name="reps" type="number" step="1" min="1" value="${esc(r.reps)}" required></label>
      <label>Series<input name="series" type="number" step="1" min="1" value="${esc(r.series)}" required></label>
      <div class="fila-botones">
        <button type="button" class="sec" data-accion="cerrar-modal">Cancelar</button>
        <button class="primario">Guardar</button>
      </div>
    </form>`;
  modal.showModal();
}

function abrirEditorDuraciones() {
  modal.innerHTML = `
    <form class="modal-form" data-form="editar-duraciones">
      <h3>Duraciones de descanso</h3>
      <p class="nota">Una o dos duraciones (en minutos).</p>
      <label>Duración 1 (min)<input name="d1" type="number" step="0.5" min="0.5" max="10" value="${minutos(duraciones[0] ?? 60)}" required></label>
      <label>Duración 2 (min, opcional)<input name="d2" type="number" step="0.5" min="0.5" max="10" value="${duraciones[1] ? minutos(duraciones[1]) : ""}" placeholder="Vacío = no usar"></label>
      <div class="fila-botones">
        <button type="button" class="sec" data-accion="cerrar-modal">Cancelar</button>
        <button class="primario">Guardar</button>
      </div>
    </form>`;
  modal.showModal();
}

/* ====================================================================== */
/*  Temporizador de descanso                                              */
/* ====================================================================== */

// Opciones de descanso, en segundos. Para añadir otra (p. ej. 120), agrégala aquí.
//const DURACIONES = [60, 90];

const temporizador = {
  visible: false,
  estado: "elegir",   // "elegir" | "corriendo" | "pausado" | "terminado"
  total: 0,           // duración de la cuenta actual (segundos)
  ultima: 90,         // última duración elegida (se resalta en el selector)
  finMs: 0,           // instante (en ms) en que termina, mientras corre
  restanteMs: 0,      // milisegundos que faltan cuando está en pausa
  reloj: null,        // id del setInterval
};

/*
 * La cuenta NO resta 1 en cada tic: calcula cuánto falta comparando con la hora
 * de fin (finMs). Así sigue siendo exacta aunque el navegador frene el
 * temporizador al cambiar de pestaña.
 */
const msRestantes = () => Math.max(0, temporizador.estado === "corriendo"
  ? temporizador.finMs - Date.now()
  : temporizador.restanteMs);
const mmss = (ms) => {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
/** Segundos → texto en minutos sin ceros sobrantes (150 → "2.5"). */
const minutos = (s) => {
  const m = s / 60;
  return Number.isInteger(m) ? String(m) : String(Math.round(m * 100) / 100);
};

/* ----- Aviso sonoro y vibración (los navegadores solo permiten sonido tras un toque del usuario) ----- */
let audio;
function prepararAudio() {
  try {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    audio.resume?.();
  } catch { /* sin audio: seguimos sin sonido */ }
}

function avisarFinDescanso() {
  try {
    if (audio) {
      [0, 0.35, 0.7].forEach((retraso) => { // tres pitidos
        const osc = audio.createOscillator();
        const vol = audio.createGain();
        osc.frequency.value = 880;
        vol.gain.value = 0.25;
        osc.connect(vol);
        vol.connect(audio.destination);
        osc.start(audio.currentTime + retraso);
        osc.stop(audio.currentTime + retraso + 0.2);
      });
    }
    navigator.vibrate?.([200, 100, 200, 100, 400]);
  } catch { /* no es crítico */ }
}

function pedirPermisoNotificaciones() {
  if (!("Notification" in window)) return;
  if (Notification.permission === "default") {
    Notification.requestPermission().catch(() => {});
  }
}

function notificarFinDescanso() {
  if (!("Notification" in window) || Notification.permission !== "granted") return;
  try {
    const n = new Notification("⏱ ¡Descanso terminado!", {
      body: "Ya puedes continuar tu entrenamiento.",
      tag: "descanso-terminado",
      renotify: true,
      requireInteraction: true,
    });
    n.onclick = () => { window.focus(); n.close(); };
  } catch {
    /* Algunos navegadores (p. ej. Chrome Android) exigen service worker para new Notification */
  }
}

/* ----- Control de la cuenta regresiva ----- */

/** Muestra el panel para elegir 60 / 90 s (se llama al guardar una serie y desde el botón ⏱). */
function ofrecerTemporizador() {
  const t = temporizador;
  t.visible = true;
  // Si ya hay una cuenta en marcha o en pausa, la dejamos como está; si no, mostramos las opciones.
  if (t.estado !== "corriendo" && t.estado !== "pausado") t.estado = "elegir";
  pintarTemporizador();
}

function iniciarTemporizador(segundos) {
  const t = temporizador;
  prepararAudio();
  pedirPermisoNotificaciones();
  t.total = t.ultima = segundos;
  t.finMs = Date.now() + segundos * 1000;
  t.estado = "corriendo";
  clearInterval(t.reloj);
  t.reloj = setInterval(tictac, 250);
  pintarTemporizador();
}

function tictac() {
  if (temporizador.estado !== "corriendo") return;
  if (msRestantes() <= 0) terminarTemporizador();
  else actualizarTiempo();
}

function pausarTemporizador() {
  const t = temporizador;
  t.restanteMs = msRestantes();
  t.estado = "pausado";
  clearInterval(t.reloj);
  pintarTemporizador();
}

function reanudarTemporizador() {
  const t = temporizador;
  prepararAudio();
  t.finMs = Date.now() + t.restanteMs;
  t.estado = "corriendo";
  clearInterval(t.reloj);
  t.reloj = setInterval(tictac, 250);
  pintarTemporizador();
}

function terminarTemporizador() {
  const t = temporizador;
  clearInterval(t.reloj);
  t.estado = "terminado";
  t.restanteMs = 0;
  avisarFinDescanso();
  notificarFinDescanso();
  pintarTemporizador();
}

function cerrarTemporizador() {
  const t = temporizador;
  clearInterval(t.reloj);
  t.visible = false;
  t.estado = "elegir";
  pintarTemporizador();
}

/* ----- Dibujado del panel ----- */

/** Solo actualiza el número y la barra (se ejecuta 4 veces por segundo, sin redibujar los botones). */
function actualizarTiempo() {
  const panel = $("#temporizador");
  const ms = msRestantes();
  const tiempo = panel.querySelector(".tmp-tiempo");
  const barra = panel.querySelector(".tmp-barra span");
  if (tiempo) tiempo.textContent = mmss(ms);
  if (barra) barra.style.width = `${Math.min(100, (ms / (temporizador.total * 1000)) * 100)}%`;
}

function pintarTemporizador() {
  const t = temporizador;
  const panel = $("#temporizador");
  panel.hidden = !t.visible;
  document.body.classList.toggle("con-temporizador", t.visible);
  if (!t.visible) return;

  panel.dataset.estado = t.estado;
  const titulo = t.estado === "terminado" ? "⏱ ¡Descanso terminado!" : "⏱ Descanso";
  const cabecera = `<div class="tmp-cab">
      <p class="tmp-titulo"${t.estado === "terminado" ? ' role="alert"' : ""}>${titulo}</p>
      <button type="button" class="tmp-cerrar" data-tmp="cerrar" aria-label="Cerrar temporizador">✕</button>
    </div>`;

  if (t.estado === "elegir") {
    panel.innerHTML = cabecera + `<div class="tmp-opciones">${duraciones.map((s) => `
      <button type="button" class="${s === t.ultima ? "primario" : ""}" data-tmp="iniciar" data-seg="${s}">${minutos(s)} min</button>`).join("")}</div>
      <button type="button" class="sec chico" data-tmp="editar-duraciones">⚙ Personalizar duraciones</button>`;
    return;
  }

  // Botón principal según el estado: Pausar / Reanudar / (si terminó) Cerrar
  const principal = {
    corriendo: `<button type="button" class="primario" data-tmp="pausar">⏸ Pausar</button>`,
    pausado: `<button type="button" class="primario" data-tmp="reanudar">▶ Reanudar</button>`,
    terminado: `<button type="button" class="sec" data-tmp="cerrar">Cerrar</button>`,
  }[t.estado];

  panel.innerHTML = cabecera + `
    <div class="tmp-tiempo" aria-label="Tiempo restante">${mmss(msRestantes())}</div>
    <div class="tmp-barra"><span></span></div>
    <div class="tmp-botones">${principal}<button type="button" data-tmp="reiniciar">↺ Reiniciar</button></div>`;
  actualizarTiempo();
}

function alClicTemporizador(ev) {
  const boton = ev.target.closest("[data-tmp]");
  if (!boton) return;
  switch (boton.dataset.tmp) {
    case "iniciar": iniciarTemporizador(Number(boton.dataset.seg)); break;
    case "pausar": pausarTemporizador(); break;
    case "reanudar": reanudarTemporizador(); break;
    case "reiniciar": iniciarTemporizador(temporizador.total); break; // vuelve a la duración elegida y arranca
    case "cerrar": cerrarTemporizador(); break;
    case "editar-duraciones": abrirEditorDuraciones(); break;
  }
}

/* ====================================================================== */
/*  Datos en vivo y sesión                                                */
/* ====================================================================== */

function suscribir() {
  detener();
  migradoOrdenProgreso = false;
  estado.listo = { planes: false, ejercicios: false, registros: false };

  cancelarSuscripciones = [
    DB.observar("planes", (docs) => {
      estado.planes = Object.fromEntries(docs.map((d) => [d.id, d]));
      estado.listo.planes = true;
      render();
    }, alFallar),

    DB.observar("ejercicios", (docs) => {
      estado.ejercicios = docs.sort((a, b) => (a.creado ?? 0) - (b.creado ?? 0));
      estado.listo.ejercicios = true;
      render();
    }, alFallar),

    DB.observar("registros", (docs) => {
      estado.registros = docs.sort((a, b) => String(a.fecha ?? "").localeCompare(String(b.fecha ?? "")) || (a.ts ?? 0) - (b.ts ?? 0));
      estado.listo.registros = true;
      render();
    }, alFallar),

        DB.observarConfigProgreso((data) => {
      const orden = Array.isArray(data.orden) ? data.orden.filter((x) => typeof x === "string") : [];
      ordenEjerciciosProgreso = (data.ordenEjercicios && typeof data.ordenEjercicios === "object" && !Array.isArray(data.ordenEjercicios))
        ? data.ordenEjercicios
        : {};

      // Migración única desde localStorage (solo para el orden de grupos).
      if (!migradoOrdenProgreso) {
        migradoOrdenProgreso = true;
        if (!orden.length) {
          try {
            const raw = localStorage.getItem("ordenProgreso");
            const local = raw ? JSON.parse(raw) : null;
            if (Array.isArray(local) && local.length) {
              ordenProgreso = local.filter((x) => typeof x === "string");
              tarea(() => DB.guardarOrdenProgreso(ordenProgreso));
              localStorage.removeItem("ordenProgreso");
              render();
              return;
            }
          } catch { /* sin localStorage */ }
        }
      }

      ordenProgreso = orden;
      render();
    }, alFallar),
  ];
}

function detener() {
  cancelarSuscripciones.forEach((cancelar) => cancelar());
  cancelarSuscripciones = [];
}

function mostrarLogin(mensaje = "", ocultarBoton = false) {
  $("#app").hidden = true;
  $("#pantalla-login").hidden = false;
  $("#login-msg").textContent = mensaje;
  $("#btn-entrar").hidden = ocultarBoton;
}

function mostrarApp(usuario) {
  $("#pantalla-login").hidden = true;
  $("#app").hidden = false;
  $("#usuario").textContent = usuario.displayName || usuario.email || "";
}

function arrancar() {
  $("#btn-entrar").addEventListener("click", () => {
    DB.entrar().catch((err) => $("#login-msg").textContent = `No se pudo iniciar sesión (${err.code || err.message}).`);
  });
  $("#btn-salir").addEventListener("click", () => DB.salir());
    document.addEventListener("visibilitychange", () => {
    if (!document.hidden && temporizador.estado === "corriendo" && msRestantes() <= 0) {
      terminarTemporizador();
    }
    if (!$("#btn-editar-progreso")) {
    const fab = document.createElement("button");
    fab.id = "btn-editar-progreso";
    fab.type = "button";
    fab.className = "fab";
    fab.hidden = true;
    fab.setAttribute("aria-label", "Editar orden en Progreso");
    fab.textContent = "✎";
    fab.addEventListener("click", () => {
      if (estado.vista !== "progreso") return;
      modoEdicionProgreso = !modoEdicionProgreso;
      render();
      aviso(modoEdicionProgreso ? "Modo edición activado" : "Modo edición desactivado");
    });
    $("#app").appendChild(fab);
  }
  
  });
  $("#btn-temporizador").addEventListener("click", ofrecerTemporizador);
  $("#temporizador").addEventListener("click", alClicTemporizador);
  $(".tabbar").addEventListener("click", (ev) => {
    const boton = ev.target.closest("[data-vista]");
    if (boton) irA(boton.dataset.vista);
  });

  if (!DB.iniciar()) {
    mostrarLogin("Falta configurar Firebase: pega tus datos en js/firebase-config.js (mira el README).", true);
    return;
  }

  DB.observarSesion((usuario) => {
    if (usuario) {
      // Al iniciar sesión (o abrir la app) siempre se parte de Hoy, en el día actual.
      estado.vista = "hoy";
      estado.diaHoy = diaDeHoy();
      mostrarApp(usuario);
      suscribir();
      render();
    } else {
      detener();
      cerrarTemporizador();
      mostrarLogin();
    }
  });
}

arrancar();
