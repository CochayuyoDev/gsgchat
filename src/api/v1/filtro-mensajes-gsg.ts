/**
 * Filtro de mensajes de GSG (pedido del dueño, 10/12; bandeja, 11/12).
 *
 * GSG ya no le escribe al cliente. Manda DATOS (los pedidos por la API 1, los
 * estados de sus rutas por el webhook de rutas, el motorizado al dar salida) y
 * GSGchat es el unico que le escribe al cliente por WhatsApp.
 *
 * Lo que GSG mande PARA el cliente no se pierde ni sale solo: con el filtro
 * encendido se queda en la bandeja «Mensajes de GSG» (tabla
 * `mensajes_gsg_retenidos`) y una persona de GSGchat lo revisa, lo corrige si
 * hace falta y lo envia ella, o lo descarta. GSG recibe 202 `estado: 'retenido'`.
 *
 *  - API 4 (POST /api/v1/chat y su alias /api/v1/send-message): se retiene en el
 *    propio handler (src/api/v1/conversaciones-gsg.ts), que ya sabe a que
 *    cliente va el tracking. «proceder cambio de ubicación» no es un mensaje al
 *    cliente: sigue funcionando como siempre.
 *  - POST /api/v1/mensajes con la clave de GSG (la que tiene
 *    `entregas:gestionar`): se retiene aqui, antes del handler, si es texto o
 *    archivo; una plantilla o una ubicacion contesta 403 MENSAJES_GSG_FILTRADOS.
 *    Stoky y las demas claves siguen igual.
 *  - Permisos: la clave de GSG ya no trae `mensajes:enviar`. Con el filtro
 *    encendido puede DEJAR mensajes en la bandeja con solo `entregas:gestionar`
 *    (las rutas lo admiten como permiso alterno); apagado, hace falta
 *    `mensajes:enviar` como antes.
 *  - Emisor: un envio con emisor «gsg» no sale nunca con el filtro encendido
 *    (src/entregas/regla-gsg.ts), por si alguna puerta nueva se lo saltara.
 *
 * El interruptor es el ajuste `filtroMensajesGsg` de Pedidos GSG (encendido de
 * fabrica). Apagarlo es la vuelta atras: solo un administrador.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { ActividadRepo } from '../../auth/actividad.js';
import { tienePermiso } from '../../auth/permisos.js';
import { normalizePhone } from '../../db/repos.js';
import type { MediaRetenida, MensajeRetenido, MensajesGsgRetenidosRepo, EstadoRetenido } from '../../db/mensajes-gsg-retenidos.js';
import { ESTADOS_RETENIDO } from '../../db/mensajes-gsg-retenidos.js';
import type { Sender, SendOutcome } from '../../outbound/sender.js';
import { tipoDeAdjuntoSaliente } from '../../admin/chat-routes.js';
import { extensionDe, idDeMedia, mediaDirectory } from '../../whatsapp/local/media.js';
import { cuerpoError } from '../errores.js';
import { obtenerMedia } from './media-saliente.js';
import { mediaSchema, TIPOS_MEDIA, respuestaDeEnvio } from './routes.js';

/** La API 4: las rutas con las que GSG escribia en el chat del cliente. */
export const RUTAS_MENSAJES_GSG = ['/api/v1/chat', '/api/v1/send-message'] as const;
/** El envio general: se filtra solo para la clave de GSG. */
export const RUTA_MENSAJES = '/api/v1/mensajes';

export const MENSAJE_FILTRO_GSG = 'GSG no envía mensajes a los clientes: lo que mande para el cliente queda en la bandeja de GSGchat y una persona lo envía. Una plantilla o una ubicación no se reciben: manda texto o un archivo.';
export const MENSAJE_RETENIDO = 'GSGchat recibió el mensaje: no sale solo. Una persona de GSGchat lo revisa y se lo envía al cliente.';

/** Una ventana de un minuto por ruta para anotar en la actividad. */
const ANOTAR_CADA_MS = 60_000;

interface Identidad {
  porToken: boolean;
  permisos: string[];
  embebido?: unknown;
  nombre?: string;
}

/** Si quien pide es una clave del paquete de GSG: la que recibe pedidos (`entregas:gestionar` explicito). */
export function esClaveDeGsg(u: Identidad | null | undefined): boolean {
  return Boolean(u?.porToken && !u.embebido && u.permisos.includes('entregas:gestionar'));
}

/** Si esta peticion es un mensaje de GSG para el cliente (lo que el filtro retiene). */
export function esMensajeDeGsg(metodo: string, ruta: string | undefined, u: Identidad | null | undefined): boolean {
  if (metodo !== 'POST' || !ruta) return false;
  if ((RUTAS_MENSAJES_GSG as readonly string[]).includes(ruta)) return true;
  return ruta === RUTA_MENSAJES && esClaveDeGsg(u);
}

export interface EstadoFiltroGsg {
  activo: boolean;
  /** Mensajes de GSG que llegaron desde que arranco este proceso (retenidos o rechazados). */
  intentos: number;
  ultimo: { ruta: string; at: string; clave: string | null } | null;
  /** Lo que espera en la bandeja a que alguien lo envie. */
  pendientes: number;
}

/** Lo que se aparta en la bandeja (ya validado por quien lo recibe). */
export interface EntradaRetener {
  ruta: string;
  idExterno: string | null;
  tracking: string | null;
  phone: string;
  texto: string | null;
  media: z.infer<typeof mediaSchema> | null;
  autor: { id: string | null; nombre: string | null; rol: string | null };
  clave: string | null;
}

export type ResultadoRetener =
  | { ok: true; retenido: MensajeRetenido; nuevo: boolean }
  | { ok: false; status: number; cuerpo: Record<string, unknown> };

export interface FiltroMensajesGsg {
  activo(): boolean;
  estado(): Promise<EstadoFiltroGsg>;
  /** Aparta un mensaje de GSG en la bandeja. El archivo, si lo hay, se baja ya: el enlace de GSG puede caducar. */
  retener(entrada: EntradaRetener, request?: FastifyRequest): Promise<ResultadoRetener>;
  /** La respuesta para GSG de un mensaje apartado. */
  respuesta(r: { retenido: MensajeRetenido; nuevo: boolean }): { codigo: number; cuerpo: Record<string, unknown> };
}

export interface DepsFiltroMensajesGsg {
  /** Si el filtro esta encendido (el ajuste `filtroMensajesGsg`). */
  activo: () => boolean;
  /** La bandeja. Sin ella (un arranque sin base) no se puede retener: se contesta 503. */
  bandeja?: MensajesGsgRetenidosRepo;
  /** Para enviar lo que una persona aprueba. */
  sender?: Sender;
  actividad?: ActividadRepo;
  mediaDir?: string;
  fetchImpl?: typeof fetch;
  ahora?: () => Date;
  log?: (mensaje: string, detalle?: Record<string, unknown>) => void;
  /** Para avisar al panel (la campana, la lista abierta) que llego uno nuevo. */
  alRetener?: (m: MensajeRetenido) => void;
}

const retenidoDeMensajesSchema = z.object({
  telefono: z.string().trim().min(6).max(30).transform((v) => normalizePhone(v)),
  texto: z.string().trim().min(1).max(4000).optional(),
  media: mediaSchema.optional(),
  autorNombre: z.string().trim().max(80).optional(),
  plantilla: z.unknown().optional(),
  ubicacion: z.unknown().optional(),
  pedirUbicacion: z.unknown().optional(),
});

const enviarSchema = z.object({
  /** El texto corregido por la persona. Sin el, sale tal cual llego. */
  texto: z.string().trim().max(4000).optional(),
});

/** Lo que GSGchat ensena de un mensaje de la bandeja (sin el telefono entero en la lista: el panel lo pide al abrir). */
export function vistaRetenido(m: MensajeRetenido) {
  return {
    id: m.id,
    estado: m.estado,
    ruta: m.ruta,
    tracking: m.tracking,
    telefono: m.phone,
    texto: m.texto,
    archivo: m.media ? { tipo: m.media.kind, nombre: m.media.nombre, mimeType: m.media.mimeType, voz: m.media.voz, url: `/admin/gsg/mensajes-retenidos/${m.id}/archivo` } : null,
    autor: { id: m.autorId, nombre: m.autorNombre, rol: m.autorRol },
    clave: m.clave,
    recibidoAt: m.recibidoAt.toISOString(),
    resueltoAt: m.resueltoAt ? m.resueltoAt.toISOString() : null,
    resueltoPor: m.resueltoPor,
    textoEnviado: m.textoEnviado,
    ultimoError: m.ultimoError,
  };
}

/** Por que no salio, en palabras. */
function motivoDeFallo(outcome: SendOutcome): string {
  if (outcome.ok) return '';
  const o = outcome as { reason?: string; error?: string; code?: string };
  return o.reason || o.error || o.code || 'no se pudo enviar';
}

/**
 * Instala el filtro. Va despues de registerAuth (necesita saber quien pide) y
 * antes de las rutas de mensajes.
 */
export function registerFiltroMensajesGsg(app: FastifyInstance, deps: DepsFiltroMensajesGsg): FiltroMensajesGsg {
  const ahora = deps.ahora ?? (() => new Date());
  const mediaDir = () => deps.mediaDir ?? mediaDirectory();
  let intentos = 0;
  let ultimo: EstadoFiltroGsg['ultimo'] = null;
  const anotado = new Map<string, number>();

  // La ruta tal como esta declarada (no la URL cruda): `/api/v1/%63hat` o una
  // barra de mas no se la saltan.
  const rutaDe = (request: FastifyRequest) => request.routeOptions?.url;

  /** Cuenta y anota en la actividad (como mucho una vez por minuto y ruta). */
  const contar = async (ruta: string, clave: string | null, accion: string, ip: string | null) => {
    intentos++;
    const at = ahora();
    ultimo = { ruta, at: at.toISOString(), clave };
    const antes = anotado.get(`${accion}:${ruta}`) ?? 0;
    if (deps.actividad && at.getTime() - antes >= ANOTAR_CADA_MS) {
      anotado.set(`${accion}:${ruta}`, at.getTime());
      // Sin el texto ni el numero del cliente: la ruta y quien.
      await deps.actividad.anotar({ usuarioId: null, usuario: clave ?? 'api', accion, detalle: { ruta, intentos }, ip, at }).catch(() => undefined);
    }
  };

  const respuesta: FiltroMensajesGsg['respuesta'] = ({ retenido, nuevo }) => ({
    codigo: nuevo ? 202 : 200,
    cuerpo: {
      ok: true,
      estado: retenido.estado === 'enviado' ? 'enviado' : retenido.estado === 'descartado' ? 'descartado' : 'retenido',
      retenidoId: retenido.id,
      duplicado: !nuevo,
      mensaje: MENSAJE_RETENIDO,
    },
  });

  const retener: FiltroMensajesGsg['retener'] = async (entrada, request) => {
    const bandeja = deps.bandeja;
    if (!bandeja) return { ok: false, status: 503, cuerpo: { ok: false, error: 'este arranque no tiene la bandeja de mensajes de GSG: no se puede recibir' } };
    if (entrada.idExterno) {
      const previo = await bandeja.porIdExterno(entrada.idExterno);
      if (previo) return { ok: true, retenido: previo, nuevo: false };
    }
    let media: MediaRetenida | null = null;
    if (entrada.media) {
      const kindPedido = entrada.media.tipo ? TIPOS_MEDIA[entrada.media.tipo] : undefined;
      if (entrada.media.tipo && !kindPedido) return { ok: false, status: 400, cuerpo: { error: 'media.tipo tiene que ser imagen, video, audio o documento' } };
      const bajado = await obtenerMedia(entrada.media, kindPedido, deps.fetchImpl ?? fetch);
      if (!bajado.ok) return { ok: false, status: 400, cuerpo: { error: bajado.error } };
      const kind = kindPedido ?? tipoDeAdjuntoSaliente(bajado.mimeType);
      const porMime = extensionDe(bajado.mimeType, kind);
      const nombre = entrada.media.nombre || null;
      const extension = porMime === '.bin' && nombre?.includes('.') ? `.${nombre.split('.').pop()!.toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5) || 'bin'}` : porMime;
      const id = idDeMedia(`gsg-retenido:${entrada.idExterno ?? Date.now()}:${Math.random().toString(36).slice(2)}`, extension);
      await writeFile(path.join(mediaDir(), id), bajado.datos);
      media = { id, kind, mimeType: bajado.mimeType, nombre, voz: kind === 'audio' && Boolean(entrada.media.voz) };
    }
    const texto = (entrada.texto ?? entrada.media?.caption ?? '').trim() || null;
    const r = await bandeja.guardar({
      ruta: entrada.ruta,
      idExterno: entrada.idExterno,
      tracking: entrada.tracking,
      phone: entrada.phone,
      texto,
      media,
      autorId: entrada.autor.id,
      autorNombre: entrada.autor.nombre,
      autorRol: entrada.autor.rol,
      clave: entrada.clave,
      recibidoAt: ahora(),
    });
    if (r.nuevo) {
      await contar(entrada.ruta, entrada.clave, 'gsg.mensajeRetenido', request?.ip ?? null);
      deps.log?.('filtro de mensajes de GSG: mensaje apartado en la bandeja', { ruta: entrada.ruta, tracking: entrada.tracking, id: r.retenido.id });
      deps.alRetener?.(r.retenido);
    }
    return { ok: true, ...r };
  };

  // --- la entrada -----------------------------------------------------------

  app.addHook('onRequest', async (request, reply) => {
    const ruta = rutaDe(request);
    if (request.method !== 'POST' || !ruta) return;
    const esApi4 = (RUTAS_MENSAJES_GSG as readonly string[]).includes(ruta);
    if (!esApi4 && ruta !== RUTA_MENSAJES) return;
    const u = request.usuario;
    if (!u || tienePermiso(u.permisos, 'mensajes:enviar')) return;
    // Sin `mensajes:enviar`, la ruta solo lo dejo pasar por `entregas:gestionar`
    // (el permiso alterno): eso solo vale para DEJAR un mensaje en la bandeja,
    // y solo a la clave de GSG con el filtro encendido.
    if (deps.activo() && esClaveDeGsg(u)) return;
    return reply.code(403).send(cuerpoError('SIN_PERMISO', 'esta clave no tiene el permiso "mensajes:enviar"'));
  });

  // POST /api/v1/mensajes con la clave de GSG: se aparta antes del handler (que lo enviaria).
  app.addHook('preHandler', async (request, reply) => {
    const ruta = rutaDe(request);
    if (ruta !== RUTA_MENSAJES || request.method !== 'POST' || !esClaveDeGsg(request.usuario) || !deps.activo()) return;
    const clave = request.usuario?.nombre ?? null;
    const b = retenidoDeMensajesSchema.parse(request.body ?? {});
    if (!b.texto && !b.media) {
      await contar(ruta, clave, 'gsg.mensajeFiltrado', request.ip ?? null);
      deps.log?.('filtro de mensajes de GSG: una plantilla o ubicación de GSG no se recibe', { ruta, clave });
      return reply.code(403).send(cuerpoError('MENSAJES_GSG_FILTRADOS', MENSAJE_FILTRO_GSG));
    }
    const idem = request.headers['idempotency-key'];
    const r = await retener(
      {
        ruta,
        idExterno: typeof idem === 'string' && idem.trim() ? `mensajes:${idem.trim().slice(0, 170)}` : null,
        tracking: null,
        phone: b.telefono,
        texto: b.texto ?? null,
        media: b.media ?? null,
        autor: { id: null, nombre: b.autorNombre ?? null, rol: null },
        clave,
      },
      request,
    );
    if (!r.ok) return reply.code(r.status).send(r.cuerpo);
    const resp = respuesta(r);
    return reply.code(resp.codigo).send(resp.cuerpo);
  });

  const estado = async (): Promise<EstadoFiltroGsg> => ({
    activo: deps.activo(),
    intentos,
    ultimo,
    pendientes: deps.bandeja ? (await deps.bandeja.contar().catch(() => null))?.pendiente ?? 0 : 0,
  });

  // --- el panel: la bandeja -------------------------------------------------

  // Si esta encendido, cuantos llegaron y cuantos esperan.
  app.get('/admin/gsg/filtro-mensajes', async () => estado());

  const sinBandeja = (reply: FastifyReply) => reply.code(503).send({ error: 'Este arranque no tiene la bandeja de mensajes de GSG.' });

  app.get('/admin/gsg/mensajes-retenidos', async (request, reply) => {
    if (!deps.bandeja) return sinBandeja(reply);
    const q = z
      .object({ estado: z.enum(ESTADOS_RETENIDO as [EstadoRetenido, ...EstadoRetenido[]]).optional(), limite: z.coerce.number().int().min(1).max(500).default(100) })
      .parse(request.query ?? {});
    const [mensajes, conteo] = await Promise.all([deps.bandeja.listar({ estado: q.estado, limite: q.limite }), deps.bandeja.contar()]);
    return { activo: deps.activo(), conteo, mensajes: mensajes.map(vistaRetenido) };
  });

  const idParam = z.object({ id: z.coerce.number().int().positive() });

  app.get('/admin/gsg/mensajes-retenidos/:id/archivo', async (request, reply) => {
    if (!deps.bandeja) return sinBandeja(reply);
    const { id } = idParam.parse(request.params);
    const m = await deps.bandeja.obtener(id);
    if (!m?.media) return reply.code(404).send({ error: 'Ese mensaje no tiene archivo.' });
    const datos = await readFile(path.join(mediaDir(), path.basename(m.media.id))).catch(() => null);
    if (!datos) return reply.code(404).send({ error: 'El archivo ya no está en el servidor.' });
    return reply.type(m.media.mimeType).header('cache-control', 'private, no-store').send(datos);
  });

  // Una persona de GSGchat lo envia (tal cual o corregido). Sale firmado por ella, no por GSG.
  app.post('/admin/gsg/mensajes-retenidos/:id/enviar', async (request, reply) => {
    if (!deps.bandeja) return sinBandeja(reply);
    if (!deps.sender) return reply.code(503).send({ error: 'Este arranque no puede enviar mensajes.' });
    const { id } = idParam.parse(request.params);
    const b = enviarSchema.parse(request.body ?? {});
    const m = await deps.bandeja.obtener(id);
    if (!m) return reply.code(404).send({ error: 'Ese mensaje ya no está en la bandeja.' });
    const texto = b.texto !== undefined ? b.texto || null : m.texto;
    if (!texto && !m.media) return reply.code(400).send({ error: 'El mensaje quedó vacío: escribe algo o descártalo.' });
    if (m.media?.kind === 'audio' && texto) return reply.code(400).send({ error: 'Un audio no lleva texto: borra el texto para enviar el audio solo.' });
    if (!(await deps.bandeja.tomar(id))) {
      return reply.code(409).send({ error: m.estado === 'enviado' ? 'Ese mensaje ya se envió.' : m.estado === 'descartado' ? 'Ese mensaje se descartó.' : 'Otra persona lo está enviando ahora mismo.', estado: m.estado });
    }
    const u = request.usuario;
    const quien = u?.nombre || u?.usuario || 'una persona';
    const firma = {
      phone: m.phone,
      category: 'UTILITY' as const,
      origen: 'persona' as const,
      autorNombre: (u?.nombre || u?.usuario || '').split(' ')[0] || undefined,
      autorRol: u?.rol,
      manual: true,
      ignorarVentana: true,
      atiendePersona: true,
    };
    let outcome: SendOutcome;
    try {
      if (m.media) {
        const datos = await readFile(path.join(mediaDir(), path.basename(m.media.id))).catch(() => null);
        if (!datos) {
          await deps.bandeja.soltar(id, 'El archivo ya no está en el servidor.');
          return reply.code(410).send({ error: 'El archivo ya no está en el servidor: descarta este mensaje o pídele a GSG que lo vuelva a mandar.' });
        }
        outcome = await deps.sender.send({
          ...firma,
          kind: 'media',
          media: { id: m.media.id, kind: m.media.kind, datos, mimeType: m.media.mimeType, filename: m.media.nombre ?? undefined, caption: m.media.kind === 'audio' ? undefined : texto ?? undefined, voz: m.media.voz },
        });
      } else {
        outcome = await deps.sender.send({ ...firma, kind: 'freeform', text: texto! });
      }
    } catch (error) {
      await deps.bandeja.soltar(id, error instanceof Error ? error.message : String(error));
      throw error;
    }
    if (!outcome.ok) {
      const motivo = motivoDeFallo(outcome);
      await deps.bandeja.soltar(id, motivo);
      const r = respuestaDeEnvio(outcome);
      return reply.code(r.codigo >= 400 ? r.codigo : 422).send({ ...r.cuerpo, error: `No salió: ${motivo}`, estado: 'pendiente' });
    }
    await deps.bandeja.marcarEnviado(id, { por: quien, texto, wamid: outcome.wamid ?? null, at: ahora() });
    return { ok: true, estado: 'enviado', mensaje: vistaRetenido((await deps.bandeja.obtener(id))!) };
  });

  app.post('/admin/gsg/mensajes-retenidos/:id/descartar', async (request, reply) => {
    if (!deps.bandeja) return sinBandeja(reply);
    const { id } = idParam.parse(request.params);
    const u = request.usuario;
    const ok = await deps.bandeja.descartar(id, { por: u?.nombre || u?.usuario || 'una persona', at: ahora() });
    if (!ok) {
      const m = await deps.bandeja.obtener(id);
      if (!m) return reply.code(404).send({ error: 'Ese mensaje ya no está en la bandeja.' });
      return reply.code(409).send({ error: m.estado === 'enviado' ? 'Ese mensaje ya se envió.' : m.estado === 'descartado' ? 'Ese mensaje ya estaba descartado.' : 'Otra persona lo está enviando ahora mismo.', estado: m.estado });
    }
    return { ok: true, estado: 'descartado' };
  });

  return { activo: deps.activo, estado, retener, respuesta };
}
