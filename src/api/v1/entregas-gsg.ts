/**
 * GSG empuja: GSGchat nunca le pide nada a GSG. El sistema de GSG (o
 * cualquiera con una clave `entregas:gestionar`) manda los pedidos del dia
 * en cuanto los tiene, y pregunta o cancela por referencia. Cada pedido es
 * un ClienteGsg con dos banderas: `faltaUbicacion` y `faltaConfirmar`.
 *
 *  POST   /api/v1/entregas                 uno o varios pedidos (entregas:gestionar)
 *  GET    /api/v1/entregas/:referencia     como va ese pedido hoy (entregas:leer)
 *  PATCH  /api/v1/entregas/:referencia     cambiar nombre, direccion, distrito, notas, urgente, los datos del envio o corregir el telefono (entregas:gestionar)
 *  GET    /api/v1/reportados               los numeros y trackings malos guardados para GSG (entregas:leer)
 *  POST   /api/v1/reportados/:tracking/correccion   GSG corrige { telefono?, tracking? } (entregas:gestionar)
 *  GET    /api/v1/trackings?dia=AAAA-MM-DD  lo que ya se hizo por WhatsApp con cada tracking del dia (entregas:leer)
 *
 * Cada respuesta a POST/PATCH/correccion trae, por pedido, lo que ya se hizo
 * HOY por WhatsApp (`whatsapp`: ya_contactado, agrupado_con, ubicacion_pedida...).
 * Solo cuenta el mismo dia: el mismo cliente otro dia es un intento nuevo.
 *
 * Cada pedido puede traer los datos del envio que salen en el primer mensaje
 * al cliente: producto, empresa {codigo, nombre}, tracking, nroPedido,
 * metodoPago, monto y remitente (ver src/entregas/datos-envio.ts).
 *  DELETE /api/v1/entregas/:referencia     cancelarlo (entregas:gestionar)
 *  POST   /api/v1/flujo                    API 2: CANCELAR o REINTENTAR el flujo de un tracking (entregas:gestionar)
 *  POST   /api/v1/seguimiento              GSG empuja el seguimiento de un tracking (entregas:gestionar)
 *
 * Cada clave tiene un tope de LIMITE_POR_MINUTO peticiones por minuto a estas
 * rutas: pasado, 429 con cuanto esperar (un bucle mal hecho en GSG no puede
 * tumbar el reparto).
 *
 * Lo que pasa despues lo cuentan los webhooks `entrega.confirmada`,
 * `entrega.avisada`, `entrega.entregada` y `entrega.incidencia` (ver
 * src/eventos/bus.ts) y la cola de reportes hacia GSG. El contrato entero,
 * en `/api/v1/openapi.json`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { responderLectura } from '../../web/cache-lectura.js';
import type { ServicioEntregas, FilaEntrega } from '../../entregas/servicio.js';
import { telefonoParaGsg } from '../../entregas/servicio.js';
import { MAX_FIRST_MESSAGE, type EntregasRepo } from '../../entregas/repo.js';
import type { ActividadRepo } from '../../auth/actividad.js';
import { datosEnvioDeCrudo, empresaEnTexto, fusionarDatosEnvio } from '../../entregas/datos-envio.js';
import { horarioGsgSchema } from '../../entregas/seguimiento-gsg.js';
import { vistaMensaje, type VistaMensaje } from '../../entregas/primer-mensaje.js';
import { enviarError, esBaseNoDisponible, ESPERA_BASE_SEGUNDOS, type CodigoError, type DetalleCampo } from '../errores.js';
import { avisosParaApi, errorDeTelefono, telefonoNoSirve, reportadoParaApi, TEXTOS_REPORTADOS, type ErrorReportado, type ReportadosRepo } from '../../entregas/reportados.js';
import { estadoDelReporteAGsg, type ReporteAGsg } from '../../entregas/reportados.js';
import { despacharReportes, encolarProblemaGsg, problemaParaGsg, type PuertoGsg } from '../../rutas/gsg.js';
import type { Reporte, RutasRepo } from '../../db/rutas.js';
import type { Entrega } from '../../entregas/repo.js';
import type { ServicioRutasGsg } from '../../rutas-gsg/servicio.js';
import type { ResultadoAvisoCambio } from '../../entregas/aviso-cambio.js';

export interface ApiEntregasGsgDeps {
  entregas: ServicioEntregas;
  /** Bitácora de peticiones entrantes desde GSG/Postman. */
  actividad?: ActividadRepo;
  /** El repo, para marcar la prioridad sin pasar por la pantalla. */
  repo?: EntregasRepo;
  /** La bandeja de numeros reportados a GSG (ver src/entregas/reportados.ts). */
  reportados?: ReportadosRepo;
  /**
   * La cola de reportes a GSG y la puerta: con ellas la bandeja dice si GSG ya
   * recibio cada problema, y una persona puede volver a mandarlo. Sin ellas la
   * bandeja funciona igual, solo sin esa columna ni ese boton.
   */
  rutas?: RutasRepo;
  gsg?: PuertoGsg;
  /** Peticiones por minuto y por clave (por defecto LIMITE_POR_MINUTO). */
  limitePorMinuto?: number;
  ahora?: () => number;
  /** El webhook de estados de rutas: un pedido de una ruta inactiva entra con el chat cerrado. Ver src/rutas-gsg. */
  rutasGsg?: ServicioRutasGsg;
  /** Avisar al cliente cuando GSG cambia datos de su pedido (dentro de 24 h). Ver src/entregas/aviso-cambio.ts. */
  avisarCambio?: (antes: Entrega, despues: Entrega) => Promise<ResultadoAvisoCambio>;
}

/** Tope por clave y minuto en /api/v1/entregas*. GSG manda en tandas de hasta 600 por llamada. */
export const LIMITE_POR_MINUTO = 120;

function referenciasDeEntrada(body: unknown): { total: number; referencias: string[] } {
  const pedidos = Array.isArray(body)
    ? body
    : body && typeof body === 'object' && Array.isArray((body as { pedidos?: unknown }).pedidos)
      ? (body as { pedidos: unknown[] }).pedidos
      : body && typeof body === 'object' ? [body] : [];
  const referencias = pedidos.slice(0, 100).flatMap((pedido) => {
    if (!pedido || typeof pedido !== 'object') return [];
    const p = pedido as Record<string, unknown>;
    const valor = p.referencia ?? p.tracking ?? p.codigoTracking ?? p.id;
    return typeof valor === 'string' || typeof valor === 'number' ? [String(valor).slice(0, 120)] : [];
  });
  return { total: pedidos.length, referencias };
}

const textoOpc = z.union([z.string().max(200), z.number()]).nullable().optional();
/**
 * El producto (y su detalle) entra con cualquier largo (pedido del dueño, 11/11):
 * GSG manda descripciones largas y rechazarlas dejaba el pedido sin mensaje.
 * Se guarda entero; en la plantilla de Meta va acortado (textos.ts, variableMeta).
 */
const textoLibreOpc = z.union([z.string(), z.number()]).nullable().optional();

/**
 * Los datos del envio que salen en el primer mensaje al cliente. Todos
 * opcionales; la empresa (tienda que vende) va como {codigo, nombre} o en
 * campos sueltos. Ver datosEnvioDeCrudo.
 */
export const CAMPOS_DATOS_ENVIO = {
  horarioEntrega: horarioGsgSchema.nullable().optional(),
  costServ: textoOpc,
  referenciaDireccion: textoOpc,
  fecRegistro: textoOpc,
  fecRuta: textoOpc,
  observacionCliente: textoOpc,
  detalleProducto: textoLibreOpc,
  telefono2: textoOpc,
  tamano: textoOpc,
  cantBultos: z.union([z.number().int().nonnegative(), z.string().regex(/^\d+$/)]).nullable().optional(),
  clientePagaDelivery: z.union([z.boolean().transform(v => v ? 'si' : 'no'), z.string().max(200)]).nullable().optional(),
  sede: textoOpc,
  tipoRuta: textoOpc,
  nroDocumento: textoOpc,
  agenciaNombre: textoOpc,
  agenciaDestino: textoOpc,
  pagoEnDestino: z.union([z.boolean().transform(v => v ? 'si' : 'no'), z.string().max(200)]).nullable().optional(),
  producto: textoLibreOpc,
  empresa: z.union([z.object({ codigo: textoOpc, nombre: textoOpc }).passthrough(), z.string().max(200)]).nullable().optional(),
  empresaCodigo: textoOpc,
  empresaNombre: textoOpc,
  tiendaCodigo: textoOpc,
  tiendaNombre: textoOpc,
  tracking: textoOpc,
  nroPedido: textoOpc,
  metodoPago: textoOpc,
  monto: textoOpc,
  remitente: textoOpc,
  /**
   * Opcional: el motorizado que GSG asignó, {nombre, telefono} o el nombre
   * suelto (o `telefonoMotorizado`). Con su teléfono, ese motorizado puede
   * escribir «proceder cambio de ubicación» a la línea de GSGchat sin nombrar
   * el pedido (pedido del dueño, 11/11). No se le escribe nada por tenerlo.
   */
  motorizado: z.union([z.object({ nombre: textoOpc, telefono: textoOpc }).passthrough(), z.string().max(120)]).nullable().optional(),
  telefonoMotorizado: textoOpc,
  /** El texto del primer mensaje al cliente, ya redactado por GSG. Sin el, va el texto de GSGchat. */
  firstMessage: z.string().max(MAX_FIRST_MESSAGE, `como mucho ${MAX_FIRST_MESSAGE} caracteres (lo que WhatsApp admite en un mensaje con botones)`).nullable().optional(),
};

/** Lo que se puede cambiar de un pedido ya mandado. El telefono no: eso es otro pedido. */
export const cambioPedidoSchema = z
  .object({
    nombre: z.string().trim().max(120).optional(),
    direccion: z.string().trim().max(300).optional(),
    distrito: z.string().trim().max(120).optional(),
    notas: z.string().trim().max(500).optional(),
    urgente: z.boolean().optional(),
    telefono: z.unknown().optional(),
    // Los datos del envio (ver src/entregas/datos-envio.ts): texto, o el monto como numero.
    ...CAMPOS_DATOS_ENVIO,
  })
  .strict();

const normalizarPedidoGsg = (body: unknown): unknown => {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const p = body as Record<string, unknown>;
  const tracking = p.tracking ?? p.codigoTracking ?? p.referencia;
  return { ...p, referencia: p.referencia ?? tracking, tracking,
    nombre: p.nombre ?? p.cliente, monto: p.monto ?? p.montoCobrar };
};

/** Texto obligatorio: no vale vacio ni solo espacios. */
const obligatorio = (max: number) => z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().min(1, 'no puede ir vacío').max(max));

/** Caracteres de control (saltos de linea, tabuladores...): un tracking con ellos no vale. */
const CONTROL = /[\u0000-\u001f\u007f]/;

/** Por que un tracking no vale, o null si vale. */
export function trackingNoValido(valor: unknown): 'tracking_falta' | 'tracking_invalido' | null {
  if (valor === undefined || valor === null || (typeof valor === 'string' && !valor.trim())) return 'tracking_falta';
  if (typeof valor !== 'string' && typeof valor !== 'number') return 'tracking_invalido';
  const t = String(valor).trim();
  return t.length > 60 || CONTROL.test(t) ? 'tracking_invalido' : null;
}

/**
 * Un pedido de GSG Courier. Lo que GSG manda siempre (obligatorio): tracking,
 * cliente, telefono, empresa, metodoPago y montoCobrar. Opcionales: distrito,
 * direccion, fecRuta, telefono2, producto y cantBultos. Los demas campos de
 * antes (costServ, sede, agencia...) se siguen aceptando para no romper a
 * quien ya los manda, pero no son parte del contrato. Ver /api/v1/openapi.json.
 */
export const pedidoSchema = z.object({
  ...CAMPOS_DATOS_ENVIO,
  referencia: z.string().trim().min(1).max(60),
  tracking: obligatorio(60).refine((t) => !CONTROL.test(t), 'tiene caracteres no válidos'),
  nombre: obligatorio(120),
  // Un telefono malo no tumba la llamada entera: se descarta ese pedido con su motivo.
  telefono: obligatorio(30),
  empresa: z.union([
    z.object({ codigo: textoOpc, nombre: textoOpc }).passthrough().refine((e) => String(e.codigo ?? '').trim() || String(e.nombre ?? '').trim(), 'lleva al menos el código o el nombre'),
    obligatorio(200),
  ]),
  metodoPago: obligatorio(200),
  monto: z.union([z.number().nonnegative('no puede ser negativo'), z.string().trim().regex(/^\d+(?:[.,]\d{1,2})?$/, 'tiene que ser un número (por ejemplo 45.50)')]),
  direccion: z.string().trim().max(300).nullable().optional(),
  distrito: z.string().trim().max(120).nullable().optional(),
  notas: z.string().trim().max(500).nullable().optional(),
  lat: z.coerce.number().min(-90).max(90).nullable().optional(),
  lng: z.coerce.number().min(-180).max(180).nullable().optional(),
  id: z.union([z.string().max(60), z.number()]).nullable().optional(),
  faltaUbicacion: z.boolean().optional(),
  faltaConfirmar: z.boolean().optional(),
  urgente: z.boolean().optional(),
});

type Pedido = z.infer<typeof pedidoSchema>;

/** El nombre del campo tal como lo manda GSG (para que el error diga lo que ellos escriben). */
const CAMPO_GSG: Record<string, string> = { nombre: 'cliente', monto: 'montoCobrar' };

/** Lo leido de un cuerpo: los pedidos validos, los fallos campo por campo y de cuales pedidos (0, 1, 2...) vienen. */
export interface LecturaParcial { pedidos: Pedido[]; detalles: DetalleCampo[]; malos: number[]; error?: string }

function resumenDe(detalles: DetalleCampo[]): string {
  const grupos = new Map<number, DetalleCampo[]>();
  for (const d of detalles) {
    const numero = d.pedido ?? Number(d.campo.match(/^pedidos\[(\d+)\]/)?.[1] ?? 0) + 1;
    grupos.set(numero, [...(grupos.get(numero) ?? []), d]);
  }
  const resumen = [...grupos.entries()].slice(0, 3).map(([numero, fallos]) => {
    const primero = fallos[0]!;
    const quien = [primero.cliente && `cliente "${primero.cliente}"`, primero.tracking && `tracking "${primero.tracking}"`].filter(Boolean).join(', ') || `pedido ${numero}`;
    return `${quien}: ${fallos.map((d) => `${d.campo.replace(/^pedidos\[\d+\]\./, '')} ${d.mensaje}`).join('; ')}`;
  }).join(' | ');
  return `${resumen}${grupos.size > 3 ? ' | Consulta los demás pedidos en detalles' : ''}`;
}

/** Todo o nada: para quien necesita el cuerpo entero valido (validar, corregir un pedido). */
export function leerCuerpo(body: unknown): Pedido[] | { error: string; detalles: DetalleCampo[] } {
  const l = leerPedidos(body);
  if (l.error) return { error: l.error, detalles: l.detalles };
  if (l.detalles.length) return { error: `${resumenDe(l.detalles)}. No se guardó ninguno.`, detalles: l.detalles };
  return l.pedidos;
}

/** Uno, una lista, o { pedidos: [...] }. Cada pedido se valida por su cuenta: los buenos pasan y los malos quedan explicados. */
export function leerPedidos(body: unknown): LecturaParcial {
  const esObjeto = Boolean(body) && typeof body === 'object' && !Array.isArray(body);
  const envuelto = esObjeto && Array.isArray((body as { pedidos?: unknown }).pedidos);
  const lista = Array.isArray(body) ? body : envuelto ? (body as { pedidos: unknown[] }).pedidos : esObjeto ? [body] : [];
  if (!lista.length) return { pedidos: [], malos: [], error: 'Manda un pedido ({tracking, cliente, telefono, empresa, metodoPago, montoCobrar, ...}), una lista de pedidos, o {pedidos: [...]}.', detalles: [{ campo: 'cuerpo', mensaje: 'vacío' }] };
  if (lista.length > 600) return { pedidos: [], malos: [], error: 'Como mucho 600 pedidos por llamada.', detalles: [{ campo: 'pedidos', mensaje: `llegaron ${lista.length}` }] };
  const pedidos: Pedido[] = [];
  const detalles: DetalleCampo[] = [];
  const malos: number[] = [];
  for (const [i, p] of lista.entries()) {
    const prefijo = lista.length > 1 || envuelto || Array.isArray(body) ? `pedidos[${i}].` : '';
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      detalles.push({ campo: prefijo.replace(/\.$/, '') || 'cuerpo', mensaje: 'tiene que ser un objeto' });
      malos.push(i);
      continue;
    }
    const normalizado = normalizarPedidoGsg(p) as Record<string, unknown>;
    const identificador = (valor: unknown, max: number) => typeof valor === 'string' || typeof valor === 'number' ? String(valor).trim().slice(0, max) || null : null;
    const identidad = { pedido: i + 1, cliente: identificador(normalizado.nombre, 120), tracking: identificador(normalizado.tracking, 60) };
    const r = pedidoSchema.safeParse(normalizado);
    if (!r.success) {
      for (const issue of r.error.issues) {
        const [primero, ...resto] = issue.path.map(String);
        const campo = primero === 'referencia' ? 'tracking' : CAMPO_GSG[primero ?? ''] ?? primero ?? 'cuerpo';
        const valor = primero ? normalizado[primero] : undefined;
        const falta = !resto.length && (valor === undefined || valor === null || (typeof valor === 'string' && !valor.trim()));
        const mensaje = falta ? 'falta (es obligatorio)' : issue.code === 'invalid_union' ? 'no tiene el formato esperado' : issue.message;
        if (!detalles.some((d) => d.campo === `${prefijo}${[campo, ...resto].join('.')}`)) detalles.push({ campo: `${prefijo}${[campo, ...resto].join('.')}`, mensaje, ...identidad });
      }
      malos.push(i);
      continue;
    }
    pedidos.push(r.data);
  }
  return { pedidos, detalles, malos };
}

/** Los pedidos tal como llegaron (uno, lista o { pedidos }), ya con los nombres de GSG normalizados. */
function pedidosCrudos(body: unknown, soloIndices?: number[]): Record<string, unknown>[] {
  const esObjeto = Boolean(body) && typeof body === 'object' && !Array.isArray(body);
  const lista = Array.isArray(body) ? body : esObjeto && Array.isArray((body as { pedidos?: unknown }).pedidos) ? (body as { pedidos: unknown[] }).pedidos : esObjeto ? [body] : [];
  return lista.slice(0, 600).filter((p, i) => (!soloIndices || soloIndices.includes(i)) && p && typeof p === 'object' && !Array.isArray(p)).map((p) => normalizarPedidoGsg(p) as Record<string, unknown>);
}

const textoDe = (v: unknown): string | null => (typeof v === 'string' || typeof v === 'number' ? String(v).trim().slice(0, 191) || null : null);

/** Como va un pedido, para otro sistema: sin ids internos de mas, con la situacion en palabras. */
export function entregaParaApi(e: FilaEntrega): Record<string, unknown> {
  return {
    referencia: e.referencia,
    // El id de este sistema (el de la base). El de GSG, si lo mandaron, va en idExterno.
    id: e.id,
    idExterno: e.externoId ?? null,
    dia: e.dia,
    // Los 9 digitos, como los maneja GSG (sin el 51 delante).
    telefono: telefonoParaGsg(e.phone),
    nombre: e.nombre,
    direccion: e.direccion,
    distrito: e.distrito,
    horarioEntrega: e.datosEnvio?.horarioEntregaDesde && e.datosEnvio?.horarioEntregaHasta ? { desde: e.datosEnvio.horarioEntregaDesde, hasta: e.datosEnvio.horarioEntregaHasta, ...(e.datosEnvio.horarioEntregaFechaDesde ? { fechaDesde: e.datosEnvio.horarioEntregaFechaDesde, fechaHasta: e.datosEnvio.horarioEntregaFechaHasta, zonaHoraria: e.datosEnvio.horarioEntregaZonaHoraria } : {}) } : null,
    notas: e.notas,
    costServ: e.datosEnvio?.costServ ?? null,
    referenciaDireccion: e.datosEnvio?.referenciaDireccion ?? null,
    fecRegistro: e.datosEnvio?.fecRegistro ?? null,
    fecRuta: e.datosEnvio?.fecRuta ?? null,
    observacionCliente: e.datosEnvio?.observacionCliente ?? null,
    detalleProducto: e.datosEnvio?.detalleProducto ?? null,
    telefono2: e.datosEnvio?.telefono2 ?? null,
    tamano: e.datosEnvio?.tamano ?? null,
    cantBultos: e.datosEnvio?.cantBultos ?? null,
    clientePagaDelivery: e.datosEnvio?.clientePagaDelivery ?? null,
    sede: e.datosEnvio?.sede ?? null,
    tipoRuta: e.datosEnvio?.tipoRuta ?? null,
    nroDocumento: e.datosEnvio?.nroDocumento ?? null,
    agenciaNombre: e.datosEnvio?.agenciaNombre ?? null,
    agenciaDestino: e.datosEnvio?.agenciaDestino ?? null,
    pagoEnDestino: e.datosEnvio?.pagoEnDestino ?? null,
    producto: e.datosEnvio?.producto ?? null,
    empresa: e.datosEnvio?.empresaCodigo || e.datosEnvio?.empresaNombre ? { codigo: e.datosEnvio?.empresaCodigo ?? null, nombre: e.datosEnvio?.empresaNombre ?? null, texto: empresaEnTexto(e.datosEnvio) } : null,
    tracking: e.datosEnvio?.tracking ?? null,
    nroPedido: e.datosEnvio?.nroPedido ?? null,
    metodoPago: e.datosEnvio?.metodoPago ?? null,
    monto: e.datosEnvio?.monto ?? null,
    remitente: e.datosEnvio?.remitente ?? null,
    firstMessage: e.datosEnvio?.firstMessage ?? null,
    estado: e.estado,
    situacion: e.situacion,
    prioridad: e.prioridad ?? 'normal',
    ubicacion: {
      estado: e.ubicacionEstado,
      lat: e.lat,
      lng: e.lng,
      mapa: e.mapsUrl,
      recibidaEn: e.ubicacionAt ? e.ubicacionAt.toISOString() : null,
      // El cliente la cambió (pidió cambiarla y mandó otra): cuándo, cuántas veces y la de antes.
      cambiada: Boolean(e.ubicacionCambiadaAt),
      cambiadaEn: e.ubicacionCambiadaAt ? e.ubicacionCambiadaAt.toISOString() : null,
      cambios: e.ubicacionCambios ?? 0,
      anterior: e.ubicacionAnteriorLat != null && e.ubicacionAnteriorLng != null ? { lat: e.ubicacionAnteriorLat, lng: e.ubicacionAnteriorLng } : null,
    },
    confirmacion: { estado: e.confirmacionEstado, intentos: e.confirmacionIntentos, respuesta: e.confirmacionRespuesta, como: e.confirmacionComo, en: e.confirmacionAt ? e.confirmacionAt.toISOString() : null },

    entregadaEn: e.entregadaAt ? e.entregadaAt.toISOString() : null,
    entregadaComo: e.entregadaComo,
    incidencia: e.incidencia ? { codigo: e.incidencia, detalle: e.incidenciaDetalle } : null,
    // El primer mensaje al cliente, aparte del pedido: si falló, el pedido sigue guardado.
    mensaje: vistaMensaje(e),
  };
}

/** Un cuerpo de POST /api/v1/entregas que no trae pedidos sino una orden sobre un tracking. */
export function esOrdenDeFlujo(cuerpo: unknown): boolean {
  return Boolean(cuerpo) && typeof cuerpo === 'object' && !Array.isArray(cuerpo) && Object.hasOwn(cuerpo as object, 'accion');
}

export async function registerApiEntregasGsg(app: FastifyInstance, deps: ApiEntregasGsgDeps): Promise<void> {
  const { entregas } = deps;
  const ahora = deps.ahora ?? (() => Date.now());
  const tope = deps.limitePorMinuto ?? LIMITE_POR_MINUTO;
  const usos = new Map<string, number[]>();

  // Historial de recepción: /panel#historial muestra tanto intentos de
  // WhatsApp como las llamadas entrantes a esta API. Solo se guardan códigos,
  // cantidades, referencias y errores; nunca teléfonos, tokens ni el JSON entero.
  const actividad = deps.actividad;
  if (actividad) {
    app.addHook('onSend', async (request, reply, payload) => {
      if (request.method !== 'POST' || (request.url.split('?')[0] ?? '') !== '/api/v1/entregas') return payload;
      try {
        const entrada = referenciasDeEntrada(request.body);
        const texto = typeof payload === 'string' ? payload : Buffer.isBuffer(payload) ? payload.toString('utf8') : '';
        let salida: Record<string, unknown> = {};
        try { salida = JSON.parse(texto) as Record<string, unknown>; } catch { /* respuesta no JSON */ }
        const creadas = Array.isArray(salida.creadas) ? salida.creadas : [];
        const repetidas = Array.isArray(salida.repetidas) ? salida.repetidas : [];
        const descartadas = Array.isArray(salida.descartadas) ? salida.descartadas : [];
        const error = typeof salida.error === 'string' ? salida.error.slice(0, 800) : null;
        const usuario = request.usuario;
        await actividad.anotar({
          usuarioId: usuario?.id ?? null,
          usuario: usuario?.nombre ?? 'API/Postman',
          accion: 'gsg.api.recepcion',
          ip: request.ip || null,
          detalle: {
            metodo: request.method,
            ruta: '/api/v1/entregas',
            http: reply.statusCode,
            estado: reply.statusCode >= 400 ? 'error' : reply.statusCode === 200 ? 'repetido' : 'recibido',
            recibidas: entrada.total,
            referencias: entrada.referencias,
            referenciasRestantes: Math.max(0, entrada.total - entrada.referencias.length),
            creadas: creadas.length,
            repetidas: repetidas.length,
            descartadas: descartadas.length,
            error,
            detalles: Array.isArray(salida.detalles) ? salida.detalles.slice(0, 12) : undefined,
          },
        });
      } catch (error) {
        request.log.warn({ err: error }, 'no se pudo guardar la recepción de GSG en el historial');
      }
      return payload;
    });
  }

  app.get('/admin/gsg/recepciones', async (request, reply) => {
    const data = deps.actividad ? await deps.actividad.listar({ accion: 'gsg.api.recepcion', limit: 100, offset: 0 }) : { items: [] };
    return responderLectura(request, reply, data);
  });

  // El tope por clave: se mira antes que nada (tras la autorizacion).
  app.addHook('preHandler', async (request, reply) => {
    if (!request.url.startsWith('/api/v1/entregas') && !request.url.startsWith('/api/v1/flujo')) return;
    const quien = request.usuario?.id ?? request.ip;
    const t = ahora();
    const lista = (usos.get(quien) ?? []).filter((x) => x > t - 60_000);
    if (lista.length >= tope) {
      const espera = Math.max(1, Math.ceil((lista[0]! + 60_000 - t) / 1000));
      reply.header('retry-after', String(espera));
      return enviarError(reply, 429, 'DEMASIADAS_PETICIONES', `Demasiadas peticiones con esta clave: como mucho ${tope} por minuto. Espera ${espera} s y vuelve a intentarlo.`, { limitePorMinuto: tope, esperaSegundos: espera });
    }
    lista.push(t);
    usos.set(quien, lista);
  });

  // Directo a la base (no por el resumen de Hoy, que tiene tope): un pedido de
  // hoy por su referencia o por el id de GSG.
  const porReferencia = async (referencia: string): Promise<FilaEntrega | undefined> => {
    const ref = referencia.trim().toLowerCase();
    if (!ref) return undefined;
    if (deps.repo) {
      const dia = entregas.diaDeHoy();
      const e = (await deps.repo.listar({ dia, q: ref, limit: 50 })).find((x) => x.referencia.toLowerCase() === ref)
        ?? (await deps.repo.listar({ dia, limit: 5000 })).find((x) => String(x.externoId ?? '').toLowerCase() === ref);
      return e ? (await entregas.entrega(e.id))?.entrega : undefined;
    }
    const r = await entregas.resumen();
    return r.entregas.find((e) => e.referencia.toLowerCase() === ref || String(e.externoId ?? '').toLowerCase() === ref);
  };

  const noExiste = (reply: FastifyReply, referencia: string) => enviarError(reply, 404, 'NO_EXISTE', `No hay ningún pedido de hoy con la referencia "${referencia}".`);

  type Descartada = { referencia: string; motivo: string; indice: number; error?: ErrorReportado };
  type Salida = { status: number; body: Record<string, unknown>; headers?: Record<string, string> } | { status: number; error: { codigo: CodigoError; mensaje: string; detalles?: unknown }; headers?: Record<string, string> };

  /** Reporta a GSG un numero o tracking malo de un pedido que mando (una vez por tracking + error). */
  const reportar = async (error: ErrorReportado, p: Record<string, unknown>, detalle?: string | null, entregaId?: number | null): Promise<void> => {
    await entregas.reportarNumero({ error, tracking: textoDe(p.tracking), referencia: textoDe(p.referencia), telefono: textoDe(p.telefono), detalle: detalle ?? null, entregaId: entregaId ?? null, pedido: p }).catch(() => undefined);
  };

  /** Lo que ya se hizo hoy por WhatsApp con esos pedidos (por id). */
  const whatsappDe = async (ids: number[]): Promise<Record<string, unknown>[]> => {
    if (!ids.length) return [];
    try {
      return (await entregas.fichasTrackings(entregas.diaDeHoy(), ids)).map(avisosParaApi);
    } catch {
      return [];
    }
  };

  /**
   * Una llamada de GSG con sus pedidos ya validados: los guarda (o reconoce
   * los que ya estaban) y reporta los numeros y trackings malos. Es lo mismo
   * para POST /api/v1/entregas y para la correccion de un reportado que no se
   * llego a guardar.
   */
  async function recibirPedidos(lectura: Pedido[], quien: string, log: { error(o: unknown, m: string): void }): Promise<Salida> {
    const creadas: Array<{ referencia: string; id: number; urgente?: boolean }> = [];
    const repetidas: string[] = [];
    const descartadas: Descartada[] = [];
    const telefonosCorregidos: Array<{ referencia: string; tracking: string; antes: string; ahora: string }> = [];
    const indiceDe = new Map(lectura.map((p, i) => [p, i]));

    // Antes de guardar: el tracking repetido en la llamada con otro telefono,
    // el tracking que ya es de otro pedido de hoy y el telefono de un
    // motorizado. No se guardan y quedan reportados (GET /api/v1/reportados).
    const aceptados: Pedido[] = [];
    const vistos = new Map<string, string>();
    const delDia: Entrega[] = deps.repo ? await deps.repo.listar({ dia: entregas.diaDeHoy(), limit: 5000 }).catch(() => [] as Entrega[]) : [];
    // Segundo numero (pedido del dueño, 12/11): el principal no sirve y el telefono2 si → se usa el segundo.
    const pasadosAlSegundo = new Map<string, { anterior: string; nuevo: string; motivo: string }>();
    /**
     * Si `phone` es el número principal que GSGchat ya descartó en este pedido
     * al pasarlo a su segundo número (marca `segundoNumero` de la bitácora) y
     * GSG no manda un segundo número distinto del que ya se usa.
     */
    const esElPrincipalDescartado = async (e: Entrega, phone: string, telefono2: unknown): Promise<boolean> => {
      if (!deps.repo) return false;
      const eventos = await deps.repo.eventos(e.id, 500).catch(() => []);
      const paso = eventos.find((ev) => ev.payload?.segundoNumero === true && ev.payload?.nuevo === e.phone);
      if (!paso || paso.payload?.anterior !== phone) return false;
      const segundo = String(telefono2 ?? '').trim();
      return !segundo || entregas.normalizarTelefono(segundo) === e.phone;
    };
    for (const p of lectura) {
      const crudo = p as unknown as Record<string, unknown>;
      const segundo = String(p.telefono2 ?? '').trim();
      if (telefonoNoSirve(p.telefono) && segundo) {
        const motivo = TEXTOS_REPORTADOS[errorDeTelefono(p.telefono)].titulo.toLowerCase();
        if (telefonoNoSirve(segundo)) {
          const detalle = `ni el número principal (${String(p.telefono)}: ${motivo}) ni el segundo número (${segundo}: ${TEXTOS_REPORTADOS[errorDeTelefono(segundo)].titulo.toLowerCase()}) son válidos`;
          descartadas.push({ referencia: p.referencia, motivo: `${TEXTOS_REPORTADOS.numero_inaccesible.titulo}: ${detalle}`, indice: indiceDe.get(p) ?? 0, error: 'numero_inaccesible' });
          await reportar('numero_inaccesible', crudo, detalle);
          continue;
        }
        // `crudo` es el mismo objeto que `p`: el principal se guarda antes de pisarlo.
        const principal = String(p.telefono);
        pasadosAlSegundo.set(p.referencia.toLowerCase(), { anterior: principal, nuevo: segundo, motivo });
        (p as { telefono: string | number; telefono2?: unknown }).telefono = segundo;
        (p as { telefono2?: unknown }).telefono2 = principal;
      }
      const phone = entregas.normalizarTelefono(String(p.telefono));
      const tracking = String(p.tracking).trim();
      const k = tracking.toLowerCase();
      const descartar = async (error: ErrorReportado, detalle: string) => {
        descartadas.push({ referencia: p.referencia, motivo: `${TEXTOS_REPORTADOS[error].titulo}: ${detalle}`, indice: indiceDe.get(p) ?? 0, error });
        await reportar(error, crudo, detalle);
      };
      if (vistos.has(k)) {
        if (phone && vistos.get(k) && vistos.get(k) !== phone) {
          await descartar('tracking_duplicado', `el tracking ${tracking} vino dos veces en la misma llamada con teléfonos distintos`);
          continue;
        }
        aceptados.push(p);
        continue;
      }
      vistos.set(k, phone ?? '');
      if (!phone) {
        aceptados.push(p);
        continue;
      }
      const mismoTracking = (e: Entrega) => e.referencia.toLowerCase() === p.referencia.toLowerCase() || String(e.datosEnvio?.tracking ?? '').toLowerCase() === k;
      // Si el de hoy esta cancelado y nunca dio su ubicacion (GSG o una persona
      // lo cancelo tras el «sin WhatsApp»), el reenvio con otro numero lo reabre.
      const vivo = delDia.find((e) => e.estado !== 'cancelada' && mismoTracking(e));
      const cancelado = vivo ? undefined : delDia.find((e) => e.estado === 'cancelada' && e.ubicacionEstado === 'pendiente' && e.phone !== phone && mismoTracking(e));
      if (vivo && vivo.phone !== phone && (await esElPrincipalDescartado(vivo, phone, p.telefono2))) {
        // GSG reenvía el pedido tal cual (un reintento) y GSGchat ya lo había
        // pasado a su segundo número porque el principal no es accesible: no
        // es una corrección. Volver al principal dejaría al cliente sin poder
        // dar su ubicación desde el número al que ya se le escribió.
        (p as { telefono: string | number }).telefono = vivo.phone;
        vistos.set(k, vivo.phone);
        aceptados.push(p);
        continue;
      }
      const otro = vivo && vivo.phone !== phone ? vivo : cancelado;
      if (otro) {
        // El mismo tracking de hoy con otro telefono: GSG corrigio el numero
        // desde su sistema (p. ej. tras un «numero invalido» o «sin WhatsApp»).
        // Se cambia el telefono del pedido y se le pide la ubicacion al nuevo.
        const r = await entregas.corregirTelefono(otro.id, String(p.telefono), quien, cancelado ? { reabrirCancelada: true } : undefined);
        if (r.ok) {
          if (!repetidas.includes(otro.referencia)) repetidas.push(otro.referencia);
          telefonosCorregidos.push({ referencia: otro.referencia, tracking, antes: otro.phone, ahora: r.entrega.phone });
          const datos = deps.repo ? fusionarDatosEnvio(r.entrega.datosEnvio, datosEnvioDeCrudo(p)) : null;
          if (datos && deps.repo) await deps.repo.actualizar(otro.id, { datosEnvio: datos });
          if (deps.reportados) await deps.reportados.marcarCorregidos(otro.datosEnvio?.tracking ?? otro.referencia, { telefono: r.entrega.phone, tracking: null, por: quien, via: 'POST /api/v1/entregas' }, new Date()).catch(() => []);
          continue;
        }
        if (r.codigo === 'telefono_de_motorizado') await descartar('telefono_de_motorizado', r.motivo);
        else if (r.codigo === 'telefono_invalido') await descartar(errorDeTelefono(p.telefono), r.motivo);
        else await descartar('tracking_de_otro_pedido', `el tracking ${tracking} ya es del pedido ${otro.referencia} de hoy, con otro teléfono, y ese pedido ya está cerrado`);
        continue;
      }
      if (deps.repo && (await deps.repo.motorizadoPorTelefono(phone).catch(() => null))) {
        await descartar('telefono_de_motorizado', `el ${phone} está registrado como motorizado`);
        continue;
      }
      aceptados.push(p);
    }

    // Sin pin: todos juntos en un solo lote del reparto (le pide la ubicacion a
    // cada uno con su ritmo). Con pin: uno a uno, ya con su ubicacion puesta.
    const sinPin = aceptados.filter((p) => !(typeof p.lat === 'number' && typeof p.lng === 'number'));
    const conPin = aceptados.filter((p) => typeof p.lat === 'number' && typeof p.lng === 'number');
    const urgentes = new Set(aceptados.filter((p) => p.urgente).map((p) => p.referencia.trim().toLowerCase()));
    const externo = (p: Pedido) => (p.id === null || p.id === undefined || p.id === '' ? null : String(p.id));
    const telefonoMalo = async (p: Pedido, motivo: string) => {
      if (telefonoNoSirve(p.telefono)) await reportar(errorDeTelefono(p.telefono), p as unknown as Record<string, unknown>, motivo);
    };

    try {
      if (sinPin.length) {
        const filas = sinPin.map((p) => ({ telefono: p.telefono, nombre: p.nombre ?? undefined, referencia: p.referencia, direccion: p.direccion ?? undefined, distrito: p.distrito ?? undefined, notas: p.notas ?? undefined, faltaUbicacion: p.faltaUbicacion ?? true, faltaConfirmacion: p.faltaConfirmar ?? false, datosEnvio: datosEnvioDeCrudo(p), externoId: externo(p) }));
        // La lista de GSG espera que una persona confirme el envío (ajuste de Hoy).
        const r = await entregas.crearVarias(filas, quien, { retener: true });
        for (const d of r.descartadas) {
          const p = sinPin[d.linea - 1];
          const malo = Boolean(p) && telefonoNoSirve(p!.telefono);
          descartadas.push({ referencia: p?.referencia ?? d.texto, motivo: d.motivo, indice: p ? (indiceDe.get(p) ?? d.linea - 1) : d.linea - 1, ...(malo ? { error: errorDeTelefono(p?.telefono) } : {}) });
          if (p) await telefonoMalo(p, d.motivo);
        }
        for (const rep of r.repetidas) if (!repetidas.includes(rep)) repetidas.push(rep);
        for (const e of r.creadas) creadas.push({ referencia: e.referencia, id: e.id });
      }
      for (const p of conPin) {
        const r = await entregas.crearAMano({ referencia: p.referencia, telefono: p.telefono, nombre: p.nombre ?? undefined, direccion: p.direccion ?? undefined, distrito: p.distrito ?? undefined, notas: p.notas ?? undefined, faltaUbicacion: false, faltaConfirmacion: p.faltaConfirmar ?? false, lat: p.lat!, lng: p.lng!, datosEnvio: datosEnvioDeCrudo(p), retener: true, externoId: externo(p) }, quien);
        if (r.ok) creadas.push({ referencia: r.entrega.referencia, id: r.entrega.id });
        else if (/ya existe/i.test(r.motivo)) {
          if (!repetidas.includes(p.referencia)) repetidas.push(p.referencia);
          // Espejo: los datos del envio nuevos de un pedido que ya estaba se guardan.
          const ya = deps.repo ? await porReferencia(p.referencia) : undefined;
          const datos = ya ? fusionarDatosEnvio(ya.datosEnvio, datosEnvioDeCrudo(p)) : null;
          if (ya && datos && deps.repo) await deps.repo.actualizar(ya.id, { datosEnvio: datos });
        } else {
          descartadas.push({ referencia: p.referencia, motivo: r.motivo, indice: indiceDe.get(p) ?? 0, ...(telefonoNoSirve(p.telefono) ? { error: errorDeTelefono(p.telefono) } : {}) });
          await telefonoMalo(p, r.motivo);
        }
      }
      // Los urgentes van primero hacia el motorizado.
      if (deps.repo && urgentes.size) {
        for (const c of creadas) {
          if (urgentes.has(c.referencia.toLowerCase())) {
            await deps.repo.actualizar(c.id, { prioridad: 'urgente' } as Parameters<EntregasRepo['actualizar']>[1]);
            c.urgente = true;
          }
        }
      }

      // Lo creado, leido otra vez de la base: si no esta, NO se contesta 201.
      const salida: Record<string, unknown>[] = [];
      for (const c of creadas) {
        const leida = await entregas.entrega(c.id);
        if (!leida) throw new Error(`el pedido ${c.referencia} (id ${c.id}) no aparece guardado tras crearlo`);
        // Llego con el numero principal malo: se anota que se usa el segundo (y si tampoco tiene WhatsApp, es «inaccesible»).
        const alSegundo = pasadosAlSegundo.get(leida.entrega.referencia.toLowerCase());
        if (alSegundo && deps.repo) await deps.repo.registrarEvento(leida.entrega.id, 'nota', `El número principal ${alSegundo.anterior} no es válido (${alSegundo.motivo}): se le escribe al segundo número ${alSegundo.nuevo}.`, { segundoNumero: true, anterior: alSegundo.anterior, nuevo: alSegundo.nuevo, motivo: alSegundo.motivo }).catch(() => undefined);
        salida.push(entregaParaApi(leida.entrega));
        // Un pedido de una ruta que GSG ya dio por inactiva entra con el chat cerrado.
        await deps.rutasGsg?.alPedido(leida.entrega);
      }
      // Los que ya estaban: si GSG cambio datos que le importan al cliente, se le
      // avisa (solo dentro de las 24 h, maximo 2 avisos) y se revisa su ruta.
      const avisosCambio: Array<{ referencia: string } & ResultadoAvisoCambio> = [];
      for (const ref of repetidas) {
        const despues = await porReferencia(ref);
        if (!despues) continue;
        await deps.rutasGsg?.alPedido(despues);
        const antes = delDia.find((e) => e.referencia.toLowerCase() === ref.toLowerCase());
        if (!antes || !deps.avisarCambio) continue;
        const aviso = await deps.avisarCambio(antes, despues).catch(() => null);
        if (aviso?.cambios.length) avisosCambio.push({ referencia: ref, ...aviso });
      }
      // Los que ya estaban: con su id, para que quien reintenta sepa que ya quedaron.
      const existentes: Array<{ referencia: string; id: number | null }> = [];
      for (const ref of repetidas) existentes.push({ referencia: ref, id: (await porReferencia(ref))?.id ?? null });

      if (!creadas.length && !repetidas.length) {
        return { status: 400, error: { codigo: 'VALIDACION', mensaje: `Ningún pedido se pudo guardar: ${descartadas.map((d) => `${d.referencia} (${d.motivo})`).join('; ')}.`,
          detalles: descartadas.map((d) => ({ campo: lectura.length > 1 ? `pedidos[${d.indice}].${d.error?.startsWith('tracking') ? 'tracking' : 'telefono'}` : d.error?.startsWith('tracking') ? 'tracking' : 'telefono', mensaje: d.motivo, ...(d.error ? { error: d.error } : {}) })) } };
      }
      // Lo que ya se hizo hoy por WhatsApp con cada uno (para no volver a escribirle).
      const whatsapp = await whatsappDe([...creadas.map((c) => c.id), ...existentes.flatMap((x) => (x.id ? [x.id] : []))]);
      // El pedido se guardo aunque su primer mensaje no haya salido: eso va aparte.
      const conAviso = salida.filter((e) => {
        const m = e.mensaje as VistaMensaje;
        return m.estado === 'reintentando' || m.estado === 'fallido' || m.estado === 'incierto';
      });
      return { status: creadas.length ? 201 : 200, body: {
        ok: true,
        creadas: salida,
        repetidas,
        existentes,
        ...(avisosCambio.length ? { avisosCambio } : {}),
        descartadas: descartadas.map(({ referencia, motivo, error }) => ({ referencia, motivo, ...(error ? { error } : {}) })),
        ...(telefonosCorregidos.length ? { telefonosCorregidos } : {}),
        whatsapp,
        ...(conAviso.length ? { avisosMensaje: conAviso.map((e) => ({ referencia: e.referencia, id: e.id, estado: (e.mensaje as VistaMensaje).estado, motivo: (e.mensaje as VistaMensaje).motivo })) } : {}),
        detalle: `${creadas.length} pedido${creadas.length === 1 ? '' : 's'} nuevo${creadas.length === 1 ? '' : 's'}${repetidas.length ? `, ${repetidas.length} ya estaba${repetidas.length === 1 ? '' : 'n'}` : ''}${telefonosCorregidos.length ? `, ${telefonosCorregidos.length} con el teléfono corregido` : ''}${descartadas.length ? `, ${descartadas.length} descartado${descartadas.length === 1 ? '' : 's'}` : ''}.${conAviso.length ? ` ${conAviso.length} quedaron guardados pero su primer mensaje no salió (se reintenta o está en la bandeja de errores).` : ''}`,
      } };
    } catch (error) {
      log.error({ err: error }, 'no se pudieron guardar los pedidos de GSG');
      const yaGuardados = creadas.map((c) => c.referencia);
      if (esBaseNoDisponible(error)) {
        return { status: 503, headers: { 'retry-after': String(ESPERA_BASE_SEGUNDOS) }, error: { codigo: 'BASE_NO_DISPONIBLE', mensaje: 'La base de datos no responde ahora mismo. Repite la MISMA llamada en unos segundos: lo que ya se hubiera guardado se reconoce por su tracking y no se duplica.', detalles: { guardados: yaGuardados } } };
      }
      return { status: 500, error: { codigo: 'ERROR_INTERNO', mensaje: 'Error interno al guardar los pedidos (quedó en el registro del servidor). Repite la MISMA llamada: lo ya guardado se reconoce por su tracking y no se duplica.', detalles: { guardados: yaGuardados } } };
    }
  }

  const responder = (reply: FastifyReply, r: Salida) => {
    for (const [k, v] of Object.entries(r.headers ?? {})) reply.header(k, v);
    if ('error' in r) return enviarError(reply, r.status, r.error.codigo, r.error.mensaje, r.error.detalles as DetalleCampo[] | undefined);
    return reply.code(r.status).send(r.body);
  };

  /** La llamada no paso la validacion: los trackings y telefonos malos igual quedan reportados. */
  const reportarDeValidacion = async (body: unknown, soloIndices?: number[]): Promise<void> => {
    for (const p of pedidosCrudos(body, soloIndices)) {
      const t = trackingNoValido(p.tracking);
      if (t) await reportar(t, p, t === 'tracking_falta' ? 'el pedido llegó sin tracking' : `tracking recibido: ${JSON.stringify(p.tracking).slice(0, 120)}`);
      const tel = p.telefono;
      if (tel === undefined || tel === null || !entregas.normalizarTelefono(String(tel))) await reportar('telefono_invalido', p, tel === undefined || tel === null || !String(tel).trim() ? 'el pedido llegó sin teléfono' : `teléfono recibido: ${String(tel).slice(0, 40)}`);
    }
  };

  app.post('/api/v1/entregas', { config: { permiso: 'entregas:gestionar' } }, async (request, reply) => {
    // Una orden de cancelar o reintentar tiene su propia direccion (API 2).
    if (esOrdenDeFlujo(request.body)) return enviarError(reply, 400, 'VALIDACION', 'Para cancelar o reintentar un pedido usa POST /api/v1/flujo (API 2); esta dirección es solo para recibir pedidos.', [{ campo: 'accion', mensaje: 'va en POST /api/v1/flujo' }]);
    const leido = leerPedidos(request.body);
    // Nada que guardar (cuerpo vacio, demasiados, o todos malos): 400 con lo que fallo en cada uno.
    if (leido.error || !leido.pedidos.length) {
      await reportarDeValidacion(request.body);
      return enviarError(reply, 400, 'VALIDACION', leido.error ?? `${resumenDe(leido.detalles)}. No se guardó ninguno.`, leido.detalles);
    }
    const quien = request.usuario?.nombre ? `${request.usuario.nombre} (API)` : 'GSG (API)';
    // Un pedido malo no frena a los demas: los buenos se guardan y los malos vuelven explicados.
    if (leido.malos.length) await reportarDeValidacion(request.body, leido.malos);
    const salida = await recibirPedidos(leido.pedidos, quien, request.log);
    if (!leido.malos.length || 'error' in salida) return responder(reply, salida);
    const nMalos = leido.malos.length;
    return responder(reply, { ...salida, body: { ...salida.body, rechazados: leido.detalles, detalle: `${String(salida.body.detalle)} ${nMalos} pedido${nMalos === 1 ? '' : 's'} rechazado${nMalos === 1 ? '' : 's'} por datos inválidos y sin guardar: ${resumenDe(leido.detalles)}.` } });
  });

  app.get<{ Params: { referencia: string } }>('/api/v1/entregas/:referencia', { config: { permiso: 'entregas:leer' } }, async (request, reply) => {
    const e = await porReferencia(request.params.referencia);
    if (!e) return noExiste(reply, request.params.referencia);
    const detalle = await entregas.entrega(e.id);
    return {
      ok: true,
      entrega: entregaParaApi(e),
      eventos: (detalle?.eventos ?? []).map((ev) => ({ en: ev.createdAt instanceof Date ? ev.createdAt.toISOString() : String(ev.createdAt), tipo: ev.tipo, detalle: ev.detalle })),
    };
  });

  // GSG cambia datos de un pedido ya mandado: lo mismo que hace
  // `recibirListaGsg` (src/entregas/servicio.ts) con una lista, pero empujado. Queda apuntado en
  // la bitacora del pedido. El telefono no se cambia aqui: es otro pedido
  // (cancelar y crear), porque al numero viejo ya se le pudo escribir.
  app.patch<{ Params: { referencia: string } }>('/api/v1/entregas/:referencia', { config: { permiso: 'entregas:gestionar' } }, async (request, reply) => {
    const leido = cambioPedidoSchema.safeParse(request.body ?? {});
    if (!leido.success) {
      const i = leido.error.issues[0];
      return enviarError(reply, 400, 'VALIDACION', `El cambio no se entiende: ${i ? `${i.path.join('.') || 'cuerpo'}: ${i.message}` : 'revisa los campos'}. Se puede cambiar nombre, direccion, distrito, notas, urgente, los datos del envío (producto, empresa, tracking, nroPedido, metodoPago, monto, remitente).`, leido.error.issues.map((x) => ({ campo: x.path.join('.') || 'cuerpo', mensaje: x.message })));
    }
    const b = leido.data;
    if (b.telefono !== undefined && typeof b.telefono !== 'string' && typeof b.telefono !== 'number') return enviarError(reply, 400, 'VALIDACION', 'El teléfono corregido tiene que ser un texto (por ejemplo "987654321").', [{ campo: 'telefono', mensaje: 'no tiene el formato esperado' }]);
    let e = await porReferencia(request.params.referencia);
    if (!e) return noExiste(reply, request.params.referencia);
    if (e.estado === 'cancelada' || e.estado === 'entregada' || e.estado === 'terminada') {
      return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'cancelada' ? 'cancelado' : e.estado === 'entregada' ? 'entregado' : 'terminado'}: ya no se cambia.`);
    }
    if (!deps.repo) return enviarError(reply, 409, 'CONFLICTO', 'En este arranque los pedidos no se pueden cambiar por la API.');
    const quien = request.usuario?.nombre ? `${request.usuario.nombre} (API)` : 'GSG (API)';
    const trackingAntes = e.datosEnvio?.tracking ?? e.referencia;
    const cambios: string[] = [];
    // GSG corrige el telefono (un numero reportado): se cambia y, si falta la
    // ubicacion, se le pide al numero nuevo por el flujo normal.
    let telefonoCorregido: string | null = null;
    if (b.telefono !== undefined) {
      const r = await entregas.corregirTelefono(e.id, String(b.telefono), quien);
      if (!r.ok) {
        if (r.codigo === 'telefono_invalido' || r.codigo === 'telefono_de_motorizado') await reportar(r.codigo, { tracking: trackingAntes, referencia: e.referencia, telefono: String(b.telefono) }, r.motivo, e.id);
        return enviarError(reply, r.codigo === 'cerrada' ? 409 : 400, r.codigo === 'cerrada' ? 'CONFLICTO' : 'VALIDACION', `No se corrigió el teléfono: ${r.motivo}.`, [{ campo: 'telefono', mensaje: r.motivo }]);
      }
      if (r.cambiado) {
        telefonoCorregido = r.entrega.phone;
        cambios.push(`teléfono corregido → ${r.entrega.phone}`);
        e = (await porReferencia(request.params.referencia)) ?? e;
      }
    }
    const patch: Record<string, unknown> = {};
    for (const campo of ['nombre', 'direccion', 'distrito', 'notas'] as const) {
      const nuevo = b[campo];
      if (nuevo !== undefined && nuevo !== ((e as unknown as Record<string, unknown>)[campo] ?? '')) {
        patch[campo] = nuevo || null;
        cambios.push(`${campo} «${(e as unknown as Record<string, unknown>)[campo] ?? '—'}» → «${nuevo || '—'}»`);
      }
    }
    if (b.urgente !== undefined && (b.urgente ? 'urgente' : 'normal') !== (e.prioridad ?? 'normal')) {
      patch.prioridad = b.urgente ? 'urgente' : 'normal';
      cambios.push(b.urgente ? 'ahora es urgente' : 'ya no es urgente');
    }
    const datos = fusionarDatosEnvio(e.datosEnvio, datosEnvioDeCrudo(b));
    if (datos) {
      patch.datosEnvio = datos;
      cambios.push('datos del envío (producto, empresa, código, monto…) actualizados');
    }
    if (!cambios.length) return { ok: true, cambios: [], entrega: entregaParaApi(e), whatsapp: await whatsappDe([e.id]), detalle: 'No había nada distinto: el pedido queda como estaba.' };
    if (Object.keys(patch).length) await deps.repo.actualizar(e.id, patch as Parameters<EntregasRepo['actualizar']>[1]);
    const otrosCambios = cambios.filter((c) => !c.startsWith('teléfono corregido'));
    if (otrosCambios.length) await deps.repo.registrarEvento(e.id, 'sincronizada', `GSG cambió (${quien}): ${otrosCambios.join('; ')}`, null, new Date());
    const fila = await porReferencia(request.params.referencia);
    // Su ruta (si cambio a una inactiva, el chat se cierra) y el aviso al cliente
    // si cambio algo que le importa (producto, monto, pago, direccion, horario).
    let avisoCliente: ResultadoAvisoCambio | null = null;
    if (fila) {
      await deps.rutasGsg?.alPedido(fila);
      if (deps.avisarCambio && Object.keys(patch).length) avisoCliente = await deps.avisarCambio(e, fila).catch(() => null);
    }
    // Lo reportado de este tracking queda corregido si cambio el telefono o el tracking.
    const trackingDespues = fila?.datosEnvio?.tracking ?? fila?.referencia ?? trackingAntes;
    const corregidos = deps.reportados && (telefonoCorregido || trackingDespues !== trackingAntes)
      ? await deps.reportados.marcarCorregidos(trackingAntes, { telefono: telefonoCorregido, tracking: trackingDespues !== trackingAntes ? trackingDespues : null, por: quien, via: 'PATCH /api/v1/entregas' }, new Date()).catch(() => [])
      : [];
    return { ok: true, cambios, entrega: fila ? entregaParaApi(fila) : null, corregidos: corregidos.map((r) => reportadoParaApi(r)), whatsapp: await whatsappDe([e.id]), ...(avisoCliente?.cambios.length ? { avisoCliente } : {}), detalle: `Pedido ${e.referencia} cambiado: ${cambios.join('; ')}.${avisoCliente?.cambios.length ? (avisoCliente.enviado ? ' Se le avisó al cliente.' : ` No se le avisó al cliente: ${avisoCliente.motivo}`) : ''}` };
  });

  // ------------------------------------------------ numeros reportados

  // La bandeja de GSG: lo que se le reporto y si ya lo corrigio. Sale de la
  // base (GSGchat no le pregunta nada a GSG).
  app.get('/api/v1/reportados', { config: { permiso: 'entregas:leer' } }, async (request, reply) => {
    const q = z.object({ estado: z.enum(['pendiente', 'corregido']).optional(), tracking: z.string().trim().max(191).optional(), limit: z.coerce.number().int().min(1).max(2000).optional() }).safeParse(request.query ?? {});
    if (!q.success) return enviarError(reply, 400, 'VALIDACION', '`estado` tiene que ser pendiente o corregido.', [{ campo: 'estado', mensaje: 'pendiente | corregido' }]);
    if (!deps.reportados) return { ok: true, total: 0, items: [] };
    const items = await deps.reportados.listar({ estado: q.data.estado, clave: q.data.tracking || undefined, limit: q.data.limit ?? 500 });
    return { ok: true, total: items.length, items: items.map((r) => reportadoParaApi(r)) };
  });

  // GSG corrige un reportado: el telefono, el tracking o los dos.
  const corregirReportado = async (request: FastifyRequest<{ Params: { tracking: string } }>, reply: FastifyReply) => {
    const leido = z.object({
      telefono: z.union([z.string().trim().min(1).max(30), z.number()]).transform(String).optional(),
      tracking: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().min(1).max(60).refine((t) => !CONTROL.test(t), 'tiene caracteres no válidos')).optional(),
    }).strict().safeParse(request.body ?? {});
    if (!leido.success || (!leido.data.telefono && !leido.data.tracking)) {
      return enviarError(reply, 400, 'VALIDACION', 'Manda el teléfono corregido, el tracking corregido o los dos: { "telefono": "987654321", "tracking": "GSG-123" }.', leido.success ? [{ campo: 'cuerpo', mensaje: 'falta telefono o tracking' }] : leido.error.issues.map((i) => ({ campo: i.path.join('.') || 'cuerpo', mensaje: i.message })));
    }
    if (!deps.reportados) return enviarError(reply, 409, 'CONFLICTO', 'En este arranque no hay bandeja de números reportados.');
    const clave = request.params.tracking.trim();
    const b = leido.data;
    const pendientes = await deps.reportados.listar({ estado: 'pendiente', clave });
    if (!pendientes.length) {
      const todos = await deps.reportados.listar({ clave, limit: 1 });
      return todos.length
        ? enviarError(reply, 409, 'CONFLICTO', `Lo reportado del tracking "${clave}" ya está corregido.`)
        : enviarError(reply, 404, 'NO_EXISTE', `No hay nada reportado con el tracking "${clave}".`);
    }
    const quien = request.usuario?.nombre ? `${request.usuario.nombre} (API)` : 'GSG (API)';
    const ref = pendientes.find((x) => x.referencia)?.referencia ?? clave;
    let e = (await porReferencia(ref)) ?? (await porReferencia(clave));
    let trackingFinal = b.tracking ?? pendientes[0]!.tracking ?? clave;
    if (e && !['cancelada', 'entregada', 'terminada'].includes(e.estado)) {
      if (b.tracking && b.tracking.toLowerCase() !== String(e.datosEnvio?.tracking ?? e.referencia).toLowerCase()) {
        const delDia = deps.repo ? await deps.repo.listar({ dia: entregas.diaDeHoy(), limit: 5000 }) : [];
        const otro = delDia.find((x) => x.id !== e!.id && x.estado !== 'cancelada' && (x.referencia.toLowerCase() === b.tracking!.toLowerCase() || String(x.datosEnvio?.tracking ?? '').toLowerCase() === b.tracking!.toLowerCase()));
        if (otro) return enviarError(reply, 409, 'CONFLICTO', `El tracking "${b.tracking}" ya es del pedido ${otro.referencia} de hoy.`);
        if (deps.repo) {
          await deps.repo.actualizar(e.id, { datosEnvio: fusionarDatosEnvio(e.datosEnvio, datosEnvioDeCrudo({ tracking: b.tracking })) ?? e.datosEnvio });
          await deps.repo.registrarEvento(e.id, 'sincronizada', `${quien} corrigió el tracking: ${e.datosEnvio?.tracking ?? e.referencia} → ${b.tracking}`, null, new Date());
        }
      }
      if (b.telefono) {
        const r = await entregas.corregirTelefono(e.id, b.telefono, quien);
        if (!r.ok) {
          if (r.codigo === 'telefono_invalido' || r.codigo === 'telefono_de_motorizado') await reportar(r.codigo, { tracking: trackingFinal, referencia: e.referencia, telefono: b.telefono }, r.motivo, e.id);
          return enviarError(reply, 400, 'VALIDACION', `No se corrigió: ${r.motivo}.`, [{ campo: 'telefono', mensaje: r.motivo }]);
        }
      }
      e = (await porReferencia(e.referencia)) ?? e;
    } else {
      // No se llego a guardar (telefono invalido, de un motorizado, tracking
      // malo...): se crea ahora con lo corregido, por el camino de siempre.
      const pedido = pendientes.find((x) => x.pedido)?.pedido;
      if (!pedido) return enviarError(reply, 409, 'CONFLICTO', `No hay un pedido guardado para "${clave}": mándalo de nuevo con POST /api/v1/entregas.`);
      const original = pedido as Record<string, unknown>;
      const corregido: Record<string, unknown> = { ...original };
      if (b.telefono) corregido.telefono = b.telefono;
      if (b.tracking) {
        const refEraTracking = !original.referencia || String(original.referencia) === String(original.tracking ?? '');
        corregido.tracking = b.tracking;
        if (refEraTracking) corregido.referencia = b.tracking;
      }
      const lectura = leerCuerpo(corregido);
      if ('error' in lectura) return enviarError(reply, 400, 'VALIDACION', `La corrección no basta: ${lectura.error}`, lectura.detalles);
      const r = await recibirPedidos(lectura, quien, request.log);
      if ('error' in r) return responder(reply, r);
      const creadas = (r.body.creadas as Array<{ id: number }>) ?? [];
      const existentes = (r.body.existentes as Array<{ id: number | null }>) ?? [];
      if (!creadas.length && !existentes.some((x) => x.id)) {
        const d = (r.body.descartadas as Array<{ motivo: string }>)?.[0];
        return enviarError(reply, 400, 'VALIDACION', `No se corrigió: ${d?.motivo ?? 'el pedido no se pudo guardar'}.`);
      }
      trackingFinal = String(lectura[0]!.tracking);
      e = await porReferencia(lectura[0]!.referencia);
    }
    const corregidos = await deps.reportados.marcarCorregidos(clave, { telefono: b.telefono ?? null, tracking: b.tracking ?? null, por: quien, via: 'POST /api/v1/reportados/correccion' }, new Date());
    return {
      ok: true,
      tracking: trackingFinal,
      corregidos: corregidos.map((r) => reportadoParaApi(r)),
      entrega: e ? entregaParaApi(e) : null,
      whatsapp: e ? await whatsappDe([e.id]) : [],
      detalle: `Corregido: ${[b.telefono ? `teléfono ${b.telefono}` : '', b.tracking ? `tracking ${b.tracking}` : ''].filter(Boolean).join(' y ')}. ${e?.envioRetenidoAt ? 'Espera «Confirmar y enviar» en Pedidos GSG.' : e?.ubicacionEstado === 'pendiente' ? 'Se le pide la ubicación al número corregido.' : ''}`.trim(),
    };
  };
  app.post<{ Params: { tracking: string } }>('/api/v1/reportados/:tracking/correccion', { config: { permiso: 'entregas:gestionar' } }, corregirReportado);

  /**
   * El reporte a GSG de cada problema, buscado en la cola por tracking + codigo
   * (la clave con la que se encola, ver `eventoIdProblema`). Una sola lectura
   * para toda la lista: la bandeja se repinta cada diez segundos.
   */
  const reportesAGsg = async (): Promise<Map<string, Reporte>> => {
    const mapa = new Map<string, Reporte>();
    if (!deps.rutas) return mapa;
    // Los mas nuevos primero: el primero de cada clave es el que vale.
    for (const r of await deps.rutas.reportesRecientes(500, 'incidencia')) {
      const problema = problemaParaGsg(r.payload);
      const clave = `${String(problema.tracking ?? '')}|${String(problema.codigo ?? '')}`;
      if (!mapa.has(clave)) mapa.set(clave, r);
    }
    return mapa;
  };
  const estadoDe = (mapa: Map<string, Reporte>, item: { tracking: string | null; error: string }): ReporteAGsg =>
    estadoDelReporteAGsg(mapa.get(`${item.tracking ?? ''}|${item.error}`) ?? null);

  // Lo mismo para la pantalla (Pedidos GSG → Números reportados), con la sesión del panel.
  app.get('/admin/entregas/reportados', async (request, reply) => {
    const q = z.object({ estado: z.enum(['pendiente', 'corregido']).optional() }).safeParse(request.query ?? {});
    if (!q.success) return enviarError(reply, 400, 'VALIDACION', '`estado` tiene que ser pendiente o corregido.');
    const items = deps.reportados ? await deps.reportados.listar({ estado: q.data.estado, limit: 500 }) : [];
    const cola = await reportesAGsg();
    return {
      ok: true,
      total: items.length,
      // `conReporteGsg` dice si la columna «Reporte a GSG» tiene datos: sin la
      // cola montada la pantalla no la ensena en vez de ensenarla vacia.
      conReporteGsg: Boolean(deps.rutas),
      items: items.map((r) => reportadoParaApi(r, deps.rutas ? estadoDe(cola, r) : null)),
    };
  });

  /**
   * «Reportar error a GSG» / «Reintentar reporte» de un problema, a mano.
   *
   * Reutiliza la MISMA cola y las mismas validaciones que el envio automatico:
   * no hay un segundo camino hacia GSG. Un reporte que fallo vuelve a
   * 'pendiente' y se despacha en el acto; dos clics seguidos no mandan dos
   * veces (el despacho hace fila y la clave idempotente es la misma).
   */
  app.post<{ Params: { clave: string } }>('/admin/entregas/reportados/:clave/reportar-a-gsg', async (request, reply) => {
    if (!deps.rutas || !deps.gsg) return enviarError(reply, 404, 'RUTA_NO_EXISTE', 'La cola de reportes a GSG no está montada en este arranque.');
    if (!deps.reportados) return enviarError(reply, 404, 'RUTA_NO_EXISTE', 'La bandeja de números reportados no está montada en este arranque.');
    const clave = String(request.params.clave ?? '').trim();
    const item = (await deps.reportados.listar({ limit: 500 })).find((x) => x.clave === clave);
    if (!item) return enviarError(reply, 404, 'NO_EXISTE', `No hay ningún problema con la clave «${clave}».`);
    const quien = request.usuario?.nombre ?? request.usuario?.usuario ?? 'alguien del panel';
    const cola = await reportesAGsg();
    const fila = cola.get(`${item.tracking ?? ''}|${item.error}`) ?? null;
    if (fila?.estado === 'enviado') {
      return { ok: true, yaEstaba: true, gsg: estadoDelReporteAGsg(fila), detalle: 'GSG ya había confirmado la recepción de este error: no se manda otra vez.' };
    }
    if (fila && fila.estado !== 'pendiente') await deps.rutas.reencolarFallidos('incidencia');
    if (!fila) {
      // Nunca se encolo (p. ej. un problema de antes de que se le reportaran a
      // GSG): se encola ahora con su formato, una sola vez por tracking+codigo.
      await encolarProblemaGsg({ encolarReporte: deps.rutas.encolarReporte, reportesRecientes: deps.rutas.reportesRecientes }, {
        tracking: item.tracking ?? item.clave,
        referencia: item.referencia,
        codigo: item.error,
        telefono: item.telefono,
        titulo: TEXTOS_REPORTADOS[item.error]?.titulo ?? item.error,
        mensaje: item.mensaje,
        detalle: item.detalle,
        origen: 'numero_reportado',
      }, { en: new Date() });
    }
    const resumen = await despacharReportes({ rutas: deps.rutas }, deps.gsg, 25, ['incidencia'], { manual: true });
    const despues = await reportesAGsg();
    const gsg = estadoDe(despues, item);
    app.log?.info?.({ clave, quien, estado: gsg.estado }, 'reporte a GSG pedido a mano');
    return {
      ok: gsg.estado === 'reportado',
      gsg,
      por: quien,
      detalle: gsg.estado === 'reportado'
        ? 'GSG confirmó que recibió el error.'
        : gsg.estado === 'sin_confirmar'
          ? `No se sabe si GSG lo recibió: ${gsg.error ?? 'no contestó a tiempo'}. Míralo en GSG antes de volver a mandarlo.`
          : `No se pudo reportar: ${gsg.error ?? resumen.errores?.[0] ?? resumen.motivo ?? 'GSG no contestó'}.`,
    };
  });
  app.post<{ Params: { tracking: string } }>('/admin/entregas/reportados/:tracking/correccion', corregirReportado);

  // El mapa de trackings de un dia: lo que ya se hizo por WhatsApp con cada
  // uno. GSG lo lee cuando quiere; GSGchat nunca se lo empuja.
  app.get('/api/v1/trackings', { config: { permiso: 'entregas:leer' } }, async (request, reply) => {
    // `?dia=` vacío es lo mismo que no mandarlo: hoy (así lo dicen el Manual y la colección de Postman).
    const q = z.object({ dia: z.preprocess((v) => (v === '' ? undefined : v), z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional()) }).safeParse(request.query ?? {});
    if (!q.success) return enviarError(reply, 400, 'VALIDACION', '`dia` va como AAAA-MM-DD (por ejemplo 2026-10-10).', [{ campo: 'dia', mensaje: 'AAAA-MM-DD' }]);
    const dia = q.data.dia ?? entregas.diaDeHoy();
    const fichas = await entregas.fichasTrackings(dia);
    // Los telefonos con los 9 digitos, como los maneja GSG.
    return { ok: true, dia, total: fichas.length, trackings: fichas.map((f) => ({ ...f, telefono: telefonoParaGsg(f.telefono) })) };
  });

  app.delete<{ Params: { referencia: string } }>('/api/v1/entregas/:referencia', { config: { permiso: 'entregas:gestionar' } }, async (request, reply) => {
    const e = await porReferencia(request.params.referencia);
    if (!e) return noExiste(reply, request.params.referencia);
    if (e.estado === 'cancelada' || e.estado === 'entregada' || e.estado === 'terminada') {
      return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'cancelada' ? 'cancelado' : e.estado === 'entregada' ? 'entregado' : 'terminado'}: no se puede cancelar.`);
    }
    const q = z.object({ motivo: z.string().max(300).optional() }).parse(request.query ?? {});
    const b = z.object({ motivo: z.string().max(300).optional() }).safeParse(request.body ?? {});
    const motivo = (b.success ? b.data.motivo : undefined) ?? q.motivo ?? 'cancelado por GSG';
    const quien = request.usuario?.nombre ? `${request.usuario.nombre} (API)` : 'GSG (API)';
    const cancelada = await entregas.cancelar(e.id, motivo, quien);
    if (!cancelada) return noExiste(reply, request.params.referencia);
    const fila = await porReferencia(request.params.referencia);
    return { ok: true, entrega: fila ? entregaParaApi(fila) : null, detalle: `Pedido ${e.referencia} cancelado: ${motivo}.` };
  });

  // El flujo de UN pedido, empujado por GSG (plan fase 2, seccion 10): la API 2,
  // POST /api/v1/flujo, con la misma clave que la recepcion de pedidos.
  // El panel lo prueba por /admin/entregas/flujo (con la sesion, sin clave).
  //  CANCELAR   el bot deja de pedirle la ubicacion (el pedido se cancela aqui).
  //  REINTENTAR GSG ya corrigio los datos: se le vuelve a escribir. Con `telefono`
  //             se corrige el numero y se le pide al nuevo; sin el, se reinicia
  //             la solicitud de ubicacion de ESE pedido (no se crea otro).
  // Una repeticion tecnica no duplica: cancelar lo cancelado o reintentar lo
  // que ya esta en camino contesta 200 sin escribirle otra vez al cliente.
  const flujoSchema = z.object({
    tracking: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).pipe(z.string().min(1, 'falta el tracking').max(120)),
    accion: z.string().transform((v) => v.trim().toUpperCase()).pipe(z.enum(['CANCELAR', 'REINTENTAR'], { errorMap: () => ({ message: 'tiene que ser CANCELAR o REINTENTAR' }) })),
    telefono: z.union([z.string(), z.number()]).transform((v) => String(v).trim()).optional(),
    motivo: z.string().trim().max(300).optional(),
    /** Solo dice lo que haria, sin cambiar nada (para probar desde Conexión o desde GSG). */
    simular: z.boolean().optional(),
  });

  /** El pedido de ese tracking: el de hoy, o el vivo mas reciente de otro dia. */
  const pedidoDelTracking = async (tracking: string): Promise<FilaEntrega | undefined> => {
    const hoy = await porReferencia(tracking);
    if (hoy || !deps.repo) return hoy;
    // GSG manda su tracking (GSG-E-205), que puede no ser la referencia (PED-205):
    // se busca por los tres, primero hoy y si no entre los vivos de otros dias.
    const ref = tracking.toLowerCase();
    const coincide = (x: Entrega) => x.referencia.toLowerCase() === ref || String(x.datosEnvio?.tracking ?? '').toLowerCase() === ref || String(x.externoId ?? '').toLowerCase() === ref;
    const masReciente = (lista: Entrega[]) => lista.filter(coincide).sort((a, b) => b.dia.localeCompare(a.dia) || b.id - a.id)[0];
    const encontrado = masReciente(await deps.repo.listar({ dia: entregas.diaDeHoy(), limit: 5000 })) ?? masReciente(await deps.repo.listar({ limit: 5000 }));
    return encontrado ? (await entregas.entrega(encontrado.id))?.entrega : undefined;
  };

  async function manejarFlujo(request: FastifyRequest, reply: FastifyReply) {
    const leido = flujoSchema.safeParse(request.body ?? {});
    if (!leido.success) {
      const detalles = leido.error.issues.map((i) => ({ campo: i.path.join('.') || 'cuerpo', mensaje: i.message }));
      return enviarError(reply, 400, 'VALIDACION', `No se entiende el aviso: ${detalles.map((d) => `${d.campo}: ${d.mensaje}`).join('; ')}. Manda { tracking, accion: "CANCELAR" | "REINTENTAR", telefono?, motivo? }.`, detalles);
    }
    const b = leido.data;
    const quien = request.usuario?.nombre ? `${request.usuario.nombre} (API)` : 'GSG (API)';
    const e = await pedidoDelTracking(b.tracking);
    if (!e) return enviarError(reply, 404, 'NO_EXISTE', `No hay ningún pedido en curso con el tracking "${b.tracking}". Los de días anteriores se cierran con el día: si hay que volver a escribirle, mándalo como pedido nuevo por POST /api/v1/entregas.`);
    const cerrado = e.estado === 'entregada' || e.estado === 'terminada';

    // Simulado: las mismas comprobaciones, sin tocar el pedido ni escribirle al cliente.
    if (b.simular) {
      const r = (detalle: string, extra: Record<string, unknown> = {}) => ({ ok: true, simulado: true, accion: b.accion, tracking: b.tracking, entrega: entregaParaApi(e), detalle, ...extra });
      if (b.accion === 'CANCELAR') {
        if (e.estado === 'cancelada') return r(`El flujo de ${e.referencia} ya está cancelado: no cambiaría nada.`, { sinCambios: true });
        if (cerrado) return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'entregada' ? 'entregado' : 'terminado'}: no queda flujo que cancelar.`);
        return r(`Se cancelaría ${e.referencia}: el bot dejaría de escribirle al cliente.`);
      }
      if (e.estado === 'cancelada' || cerrado) return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'cancelada' ? 'cancelado' : e.estado === 'entregada' ? 'entregado' : 'terminado'}: no se reintenta.`);
      if (e.envioRetenidoAt) return enviarError(reply, 409, 'ESPERA_CONFIRMACION', `${e.referencia} espera que confirmes su envío («Confirmar y enviar»).`);
      if (b.telefono) {
        const nuevo = entregas.normalizarTelefono(b.telefono);
        if (!nuevo) return enviarError(reply, 400, 'VALIDACION', 'No se corregiría el teléfono: no es un número válido.', [{ campo: 'telefono', mensaje: 'no es un número válido' }]);
        if (nuevo !== e.phone) return r(`Se corregiría el teléfono de ${e.referencia} a ${nuevo} y se le escribiría al número nuevo.`);
      }
      return r(`Se reiniciaría la solicitud de ubicación de ${e.referencia} y se le volvería a mandar la plantilla.`);
    }

    if (b.accion === 'CANCELAR') {
      if (e.estado === 'cancelada') return { ok: true, accion: b.accion, tracking: b.tracking, sinCambios: true, entrega: entregaParaApi(e), detalle: `El flujo de ${e.referencia} ya estaba cancelado.` };
      if (cerrado) return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'entregada' ? 'entregado' : 'terminado'}: no queda flujo que cancelar.`);
      await entregas.cancelar(e.id, b.motivo || 'GSG canceló el flujo', quien);
      const fila = (await entregas.entrega(e.id))?.entrega ?? e;
      return { ok: true, accion: b.accion, tracking: b.tracking, entrega: entregaParaApi(fila), detalle: `Flujo de ${e.referencia} cancelado: no se le vuelve a escribir al cliente.` };
    }

    // REINTENTAR
    if (e.estado === 'cancelada' || cerrado) return enviarError(reply, 409, 'CONFLICTO', `El pedido ${e.referencia} ya está ${e.estado === 'cancelada' ? 'cancelado' : e.estado === 'entregada' ? 'entregado' : 'terminado'}: no se reintenta. Si es un pedido nuevo, mándalo por POST /api/v1/entregas.`);
    if (b.motivo) await deps.repo?.registrarEvento(e.id, 'nota', `GSG pide reintentar (${quien}): ${b.motivo}`, null, new Date()).catch(() => undefined);
    if (b.telefono) {
      const r = await entregas.corregirTelefono(e.id, b.telefono, quien);
      if (!r.ok) {
        if (r.codigo === 'telefono_invalido' || r.codigo === 'telefono_de_motorizado') await reportar(r.codigo, { tracking: b.tracking, referencia: e.referencia, telefono: b.telefono }, r.motivo, e.id);
        return enviarError(reply, r.codigo === 'cerrada' ? 409 : 400, r.codigo === 'cerrada' ? 'CONFLICTO' : 'VALIDACION', `No se corrigió el teléfono: ${r.motivo}.`, [{ campo: 'telefono', mensaje: r.motivo }]);
      }
      if (r.cambiado) {
        const corregidos = deps.reportados ? await deps.reportados.marcarCorregidos(e.datosEnvio?.tracking ?? e.referencia, { telefono: r.entrega.phone, tracking: null, por: quien, via: 'POST /api/v1/flujo (REINTENTAR)' }, new Date()).catch(() => []) : [];
        const fila = (await entregas.entrega(e.id))?.entrega ?? e;
        return { ok: true, accion: b.accion, tracking: b.tracking, telefonoCorregido: r.entrega.phone, entrega: entregaParaApi(fila), corregidos: corregidos.map((r) => reportadoParaApi(r)), whatsapp: await whatsappDe([e.id]), detalle: `Teléfono de ${e.referencia} corregido a ${r.entrega.phone}: se le escribe al número nuevo.` };
      }
    }
    const r = await entregas.volverAPedirUbicacion(e.id, quien);
    if (!r.ok) {
      // La misma orden repetida: lo de antes todavia esta en camino, no se le escribe dos veces.
      if (r.codigo === 'MENSAJE_EN_CURSO') return { ok: true, accion: b.accion, tracking: b.tracking, sinCambios: true, entrega: entregaParaApi(e), detalle: r.motivo };
      return enviarError(reply, r.status, r.codigo, r.motivo);
    }
    const fila = (await entregas.entrega(e.id))?.entrega ?? e;
    return { ok: true, accion: b.accion, tracking: b.tracking, entrega: entregaParaApi(fila), whatsapp: await whatsappDe([e.id]), detalle: `Se le vuelve a pedir la ubicación para ${e.referencia}.` };
  }

  // API 2: GSG pide cancelar o reintentar un tracking.
  app.post('/api/v1/flujo', { config: { permiso: 'entregas:gestionar' } }, async (request, reply) => manejarFlujo(request, reply));

  // La prueba desde «Nuestra API» (con la sesión del panel): la misma lógica, sin clave de API.
  app.post('/admin/entregas/flujo', async (request, reply) => manejarFlujo(request, reply));

  // GSG empuja el seguimiento de un pedido (posicion del motorizado, punto
  // actual, punto del cliente y paradas). GSGchat nunca se lo pide: guarda el
  // ultimo de cada tracking y con el contesta al cliente mientras sea reciente.
  app.post('/api/v1/seguimiento', { config: { permiso: 'entregas:gestionar' } }, async (request, reply) => {
    const r = await entregas.recibirSeguimiento(request.body);
    if (!r.ok) return enviarError(reply, r.status, r.codigo, r.detalle, r.motivo ? { motivo: r.motivo } : undefined);
    return reply.code(201).send(r);
  });
}
