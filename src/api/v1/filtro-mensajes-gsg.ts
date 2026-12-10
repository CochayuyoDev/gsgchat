/**
 * Filtro de mensajes de GSG (pedido del dueño, 10/12).
 *
 * GSG ya no le escribe al cliente. Manda DATOS (los pedidos por la API 1, los
 * estados de sus rutas por el webhook de rutas, el motorizado al dar salida) y
 * GSGchat es el unico que redacta y envia mensajes por WhatsApp.
 *
 * Tres capas, para que una que falle no deje salir nada:
 *  1. Entrada (este archivo): con el filtro encendido,
 *     - la API 4 (POST /api/v1/chat y su alias /api/v1/send-message), que solo
 *       usa GSG, contesta 403 MENSAJES_GSG_FILTRADOS a cualquier clave;
 *     - POST /api/v1/mensajes contesta lo mismo a una clave del paquete de GSG
 *       (la que tiene `entregas:gestionar`). Las demas claves (Stoky, scripts)
 *       siguen igual. La IA operadora entra por aqui con la identidad de la
 *       clave que le dio la orden, asi que tambien queda cubierta.
 *  2. Permisos: `mensajes:enviar` ya no esta en el paquete de GSG
 *     (src/auth/permisos.ts), y «Poner al día» no se lo vuelve a dar.
 *  3. Emisor: un mensaje con emisor «gsg» no sale (src/entregas/regla-gsg.ts).
 *
 * El interruptor es el ajuste `filtroMensajesGsg` de Pedidos GSG (encendido de
 * fabrica). Apagarlo es la vuelta atras: solo un administrador, y queda en la
 * actividad como cualquier cambio de ajustes. Cada intento filtrado se anota
 * en la actividad (como mucho uno por minuto y ruta, para que un GSG que
 * reintenta no la llene) y se cuenta.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { ActividadRepo } from '../../auth/actividad.js';
import { cuerpoError } from '../errores.js';

/** La API 4: las rutas con las que GSG escribia en el chat del cliente. */
export const RUTAS_MENSAJES_GSG = ['/api/v1/chat', '/api/v1/send-message'] as const;
/** El envio general: se filtra solo para la clave de GSG. */
export const RUTA_MENSAJES = '/api/v1/mensajes';

export const MENSAJE_FILTRO_GSG = 'GSG no envía mensajes a los clientes. Manda los datos (POST /api/v1/entregas, POST /api/v1/rutas/estado) y GSGchat le escribe al cliente.';

/** Una ventana de un minuto por ruta para anotar en la actividad. */
const ANOTAR_CADA_MS = 60_000;

interface Identidad {
  porToken: boolean;
  permisos: string[];
  embebido?: unknown;
}

/** Si quien pide es una clave del paquete de GSG: la que recibe pedidos (`entregas:gestionar` explicito). */
export function esClaveDeGsg(u: Identidad | null | undefined): boolean {
  return Boolean(u?.porToken && !u.embebido && u.permisos.includes('entregas:gestionar'));
}

/** Si esta peticion es un mensaje de GSG que el filtro no deja pasar. */
export function esMensajeDeGsg(metodo: string, ruta: string | undefined, u: Identidad | null | undefined): boolean {
  if (metodo !== 'POST' || !ruta) return false;
  if ((RUTAS_MENSAJES_GSG as readonly string[]).includes(ruta)) return true;
  return ruta === RUTA_MENSAJES && esClaveDeGsg(u);
}

export interface EstadoFiltroGsg {
  activo: boolean;
  /** Intentos filtrados desde que arranco este proceso. */
  intentos: number;
  ultimo: { ruta: string; at: string; clave: string | null } | null;
}

export interface DepsFiltroMensajesGsg {
  /** Si el filtro esta encendido (el ajuste `filtroMensajesGsg`). */
  activo: () => boolean;
  actividad?: ActividadRepo;
  ahora?: () => Date;
  log?: (mensaje: string, detalle?: Record<string, unknown>) => void;
}

/**
 * Instala el filtro. Va despues de registerAuth (necesita saber quien pide) y
 * antes de las rutas de mensajes: corre en onRequest, antes de leer el cuerpo.
 */
export function registerFiltroMensajesGsg(app: FastifyInstance, deps: DepsFiltroMensajesGsg): { estado(): EstadoFiltroGsg } {
  const ahora = deps.ahora ?? (() => new Date());
  let intentos = 0;
  let ultimo: EstadoFiltroGsg['ultimo'] = null;
  const anotado = new Map<string, number>();

  // La ruta tal como esta declarada (no la URL cruda): `/api/v1/%63hat` o una
  // barra de mas no se la saltan.
  const rutaDe = (request: FastifyRequest) => request.routeOptions?.url;

  app.addHook('onRequest', async (request, reply) => {
    const ruta = rutaDe(request);
    if (!esMensajeDeGsg(request.method, ruta, request.usuario) || !deps.activo()) return;
    intentos++;
    const at = ahora();
    const clave = request.usuario?.porToken ? request.usuario.nombre : null;
    ultimo = { ruta: ruta!, at: at.toISOString(), clave };
    deps.log?.('filtro de mensajes de GSG: petición rechazada', { ruta, clave });
    const antes = anotado.get(ruta!) ?? 0;
    if (deps.actividad && at.getTime() - antes >= ANOTAR_CADA_MS) {
      anotado.set(ruta!, at.getTime());
      // Sin cuerpo (no se ha leido) ni datos del cliente: la ruta y quien.
      await deps.actividad
        .anotar({ usuarioId: null, usuario: clave ?? 'api', accion: 'gsg.mensajeFiltrado', detalle: { ruta, intentos }, ip: request.ip ?? null, at })
        .catch(() => undefined);
    }
    return reply.code(403).send(cuerpoError('MENSAJES_GSG_FILTRADOS', MENSAJE_FILTRO_GSG));
  });

  const estado = (): EstadoFiltroGsg => ({ activo: deps.activo(), intentos, ultimo });

  // Lo que ve el panel: si esta encendido y cuantas veces GSG intento escribir.
  app.get('/admin/gsg/filtro-mensajes', async () => estado());

  return { estado };
}
