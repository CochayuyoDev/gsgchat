/**
 * API de operacion: campanas, estado del numero, contactos, ubicaciones,
 * entregas, plantillas y enlaces de rastreo. Protegida con un token de
 * administracion; no esta pensada para quedar expuesta a internet sin un
 * proxy delante.
 */

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Config } from '../config.js';
import { normalizePhone, type Repos } from '../db/repos.js';
import type { OutboundQueue } from '../outbound/queue.js';
import { dailyCapFor } from '../outbound/throttle.js';
import type { ServicioIA } from '../ia/servicio.js';
import type { ServicioEnvioAutomatico } from '../envio-automatico/servicio.js';
import type { ServicioPlan } from '../plan/servicio.js';


import type { TrackingHub } from '../tracking/realtime.js';
import type { Sender } from '../outbound/sender.js';
import { extractLocation } from '../geo/extract.js';
import type { SettingsService } from '../settings/service.js';
import type { WhatsAppClient } from '../whatsapp/client.js';
import { algunaLineaConectada, algunaLineaConfigurada, estadoConexion, nombrarLineas } from '../whatsapp/estado-conexion.js';
import { CATALOG, type CatalogTemplate } from '../templates/catalog.js';
import { hasErrors, lintTemplate } from '../templates/lint.js';
import { countVariables } from '../templates/render.js';
import { syncTemplates } from '../templates/registry.js';
import { clienteDeMeta } from '../templates/cliente-meta.js';
import { pushTemplates } from '../templates/push.js';
import { registerAutomationRoutes } from './automation-routes.js';
import { registerFlujoRoutes } from './flujo-routes.js';
import { registerChatRoutes } from './chat-routes.js';
import { registerPrivacidadRoutes } from './privacidad-routes.js';
import { responderLectura } from '../web/cache-lectura.js';
import { registerLeadsRoutes } from './leads-routes.js';
import { registerRutasRoutes } from './rutas-routes.js';
import { alCambiarHorario } from '../rutas/despertador.js';
import { crearPuertoGsg } from '../rutas/gsg.js';
import { conexionGsgVigente } from '../rutas/conexion-gsg.js';
import { opcionesDesdeConfig } from '../rutas/motor.js';
import type { Monitor } from '../salud/monitor.js';
import { politicaDesdeConfig, type Politica } from '../salud/politica.js';
import { VERSION } from '../version.js';
import { ZONAS_HORARIAS, ajustesGeneralesPatchSchema, ATAJOS_POR_DEFECTO, fechaDelNegocio, type ServicioAjustes } from '../ajustes/generales.js';
import { COMANDOS_CHAT } from '../entregas/comando-cambio-ubicacion.js';
import { horaLocal } from '../salud/ritmo.js';
import type { ServicioStickers } from '../stickers/stickers.js';
import { aCsvCon } from './csv.js';
import { providerOf } from '../settings/service.js';
import { avisosDeMeta } from '../whatsapp/avisos-meta.js';


import { TITULO_ALERTA, type TipoAlertaHoy } from '../entregas/alertas-hoy.js';
import { ventanaDeEntrega } from '../entregas/horario-distrito.js';

import { registerBuscarRoutes } from './buscar-routes.js';
import { atenderRespuestaDeRuta } from '../rutas/inbound.js';
import { crearPuertoEnEspera } from '../rutas/gsg.js';
import { registrarEventosPanel } from '../web/eventos-panel-routes.js';

/** El dia de la semana como lo lee una persona (0 = domingo, como Date#getDay). */
const NOMBRES_DIA = ['domingo', 'lunes', 'martes', 'miércoles', 'jueves', 'viernes', 'sábado'];

export interface AdminDeps {
  /**
   * La clave de `number_state` del numero vigente (src/salud/numero.ts). Tiene
   * que ser la misma que usa el monitor de salud: si no, la pantalla ensena las
   * cifras de otro numero.
   */
  numeroDeSalud?: () => string;
  /** La conexion con Stoky configurable desde la pantalla (para el enlace al panel). */
  conexionStoky?: import('../stoky/conexion.js').ServicioConexionStoky;
  /** El entrenamiento del asistente (para la lista de primeros pasos del inicio). */
  entrenamiento?: import('../entrenamiento/servicio.js').ServicioEntrenamiento;
  /** La voz del asistente: desde el chat, un texto puede salir como nota de voz. */
  voz?: import('../voz/servicio.js').ServicioVoz;
  lineas?: import('../whatsapp/lineas.js').ServicioLineas;
  /** El cliente de cada linea: con varias, «conectado» es que quede alguna viva, no solo la principal. */
  registroClientes?: import('../whatsapp/registro.js').RegistroClientes;
  /** La puerta a GSG (la configurable desde la pantalla). Sin ella, la del .env. */
  gsg?: import('../rutas/gsg.js').PuertoGsg;
  /** Las entregas del dia: ligan cada conversacion guardada a su pedido. Ver src/entregas. */
  entregas?: import('../entregas/servicio.js').ServicioEntregas;
  /** La conexion con GSG de ESTA tienda (sus descartes y su cuadre). */
  conexionGsg?: import('../rutas/conexion-gsg.js').ServicioConexionGsg;
  repos: Repos;
  bus?: import('../eventos/bus.js').Bus;
  config: Config;
  settings: SettingsService;
  queue: OutboundQueue;
  sender: Sender;
  wa: WhatsAppClient;
  hub: TrackingHub;
  /** Los ajustes generales editables desde la pantalla. Ver src/ajustes. */
  ajustes?: ServicioAjustes;
  /** Los stickers, para las respuestas rapidas con sticker. */
  stickers?: ServicioStickers;
  /** El monitor de salud y la politica de ritmo. Ver src/salud. */
  salud?: Monitor;
  politica?: () => Politica;
  /** El asistente de IA, para saber si esta listo (primeros pasos). */
  ia?: ServicioIA;
  /** La lista de envio automatico: el reparto se queda con los numeros que ya estaban en ella. */
  lista?: ServicioEnvioAutomatico;
  /** Donde se guardan los adjuntos; por defecto, .wa-media. */
  mediaDir?: string;
  plan?: ServicioPlan;
  /** "Que todo funcione": la campana avisa del cupo que no alcanza, la prueba de la manana fallida y la copia fallida. */
  fiabilidad?: import('../salud/fiabilidad.js').ServicioFiabilidad;
}

const phoneSchema = z
  .string()
  .min(6)
  .transform((value) => normalizePhone(value))
  .refine((value) => value.length >= 6, 'telefono demasiado corto');

const campaignSchema = z.object({
  name: z.string().min(1),
  templateName: z.string().min(1),
  templateLanguage: z.string().default('es'),
  category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']).default('MARKETING'),
  /** Destinatarios explicitos; si se omite, va a todos los que tienen opt-in. */
  recipients: z
    .array(z.object({ phone: phoneSchema, variables: z.array(z.string()).default([]) }))
    .optional(),
  /** Goteo: como mucho tantos por hora. Vacio = el ritmo general del marcapasos. */
  ritmoPorHora: z.coerce.number().int().positive().optional(),
  /** Cuantos salen primero para mirar como cae. Vacio = 10 % (5-20); 0 = sin canario. */
  canario: z.coerce.number().int().nonnegative().optional(),
  canarioEsperaMin: z.coerce.number().int().positive().default(60),
});

const trackingSchema = z.object({
  phone: phoneSchema.optional(),
  label: z.string().max(120).optional(),
  ttlMinutes: z.number().int().positive().max(24 * 60).optional(),
  /** Manda el enlace de seguimiento al contacto por WhatsApp. */
  notify: z.boolean().default(false),
});

const pageSchema = z.object({
  limit: z.coerce.number().int().positive().max(500).default(50),
  offset: z.coerce.number().int().nonnegative().default(0),
});

const importSchema = z.object({
  source: z.string().min(1).max(120),
  contacts: z
    .array(z.object({ phone: z.string().min(1), name: z.string().max(200).optional() }))
    .max(20_000)
    .optional(),
  /** Alternativa: una linea por contacto, "telefono,nombre". */
  text: z.string().max(2_000_000).optional(),
});

/** "51987654321, Ana Perez" -> { phone, name }. Ignora lineas vacias y cabeceras. */
export function parseContactLines(text: string): Array<{ phone: string; name?: string }> {
  const out: Array<{ phone: string; name?: string }> = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const [first, ...rest] = line.split(/[,;\t]/).map((cell) => cell.trim());
    const phone = normalizePhone(first ?? '');
    if (phone.length < 6) continue;
    const name = rest.filter(Boolean).join(' ').trim();
    out.push(name ? { phone, name } : { phone });
  }
  return out;
}

export async function registerAdminRoutes(app: FastifyInstance, deps: AdminDeps): Promise<void> {
  const { repos, config, queue, sender, settings, wa, hub } = deps;
  registrarEventosPanel(app, deps.bus, deps.repos);
  // Sin Meta (cliente local o WAHA) no hay id de numero: se usa una clave fija
  // para que el estado, la pausa y el monitor hablen de la misma fila.
  // La fila de `number_state` del numero vigente: la misma que escribe el
  // monitor de salud (ver src/salud/numero.ts). Sin la de la tienda, la de
  // siempre: solo el id de Meta, o 'local'.
  const phoneNumberId = deps.numeroDeSalud ?? (() => settings.current().phoneNumberId || 'local');
  // Con varias lineas, «conectado» = queda alguna viva (ver src/whatsapp/estado-conexion.ts).
  const fuentesConexion = { settings, wa, registro: deps.registroClientes ?? null, preferida: deps.lineas?.preferida ? () => deps.lineas!.preferida!() : null };

  // Quien entra lo decide registerAuth (cookie de sesion o clave de API).

  await registerAutomationRoutes(app, { repos, sender });
  // El flujo de GSGchat que se ve arriba del Inicio (empresa → WhatsApp → 1.er mensaje → SÍ/NO → 2.º mensaje).
  await registerFlujoRoutes(app, {
    repos,
    settings,
    fuentes: fuentesConexion,
    nombreNegocio: () => deps.ajustes?.nombreNegocio() ?? config.businessName,
    entregas: deps.entregas,
    lineas: deps.lineas,
    registroClientes: deps.registroClientes,
    ia: deps.ia ?? null,
  });
  const gsg = deps.gsg ?? crearPuertoGsg(config);
  await registerChatRoutes(app, { repos, sender, config, settings, mediaDir: deps.mediaDir, voz: deps.voz, gsg, ajustes: deps.ajustes, ia: deps.ia, lineas: deps.lineas });
  // BAJA y «borren mis datos»: lo atiende el equipo (src/privacidad).
  await registerPrivacidadRoutes(app, { repos, mediaDir: deps.mediaDir, sender });
  await registerLeadsRoutes(app, {
    repos,
    // Lo que se conecto desde la pantalla manda; el .env es el valor inicial.
    panelStoky: () => deps.conexionStoky?.estado().panelUrl || config.STOKY_PANEL_URL,
    // Cerrar la ficha cierra tambien la conversacion: se respalda y se limpia.

  });


  // El buscador global (Ctrl K) y "que paso con este mensaje". Ver buscar-routes.ts.
  await registerBuscarRoutes(app, { repos, entregas: deps.entregas });
  await registerRutasRoutes(app, {
    repos,
    config,
    gsg,
    opciones: opcionesDesdeConfig(config),
    salud: deps.salud,
    supervisor: () => deps.ajustes?.supervisor() ?? config.RUTAS_SUPERVISOR,
    usaPlantillas: () => providerOf(settings.current()) === 'cloud',
    conBoton: () => providerOf(settings.current()) === 'cloud' || config.WHATSAPP_NATIVE_BUTTONS,
    horarioMensaje: (pedido) => {
      if (!deps.entregas) return null;
      const a = deps.entregas.ajustes();
      const v = ventanaDeEntrega(pedido, a);
      return { desde: v.desde, hasta: v.hasta, extendidoHasta: v.extendidoHasta };
    },
    nombreNegocio: () => deps.ajustes?.nombreNegocio() ?? config.businessName,
    lista: deps.lista,
    ajustes: deps.ajustes,
  });

  // --- ajustes generales: lo que se cambia desde la pantalla ----------------

  /** Lo guardado, lo del servidor debajo, y lo efectivo (lo que manda ahora). */
  app.get('/admin/ajustes', async (_request, reply) => {
    if (!deps.ajustes) return reply.code(404).send({ error: 'los ajustes generales no estan activos en este arranque' });
    const p = politicaVigente();
    return {
      guardado: deps.ajustes.actual(),
      servidor: deps.ajustes.servidor(),
      zonasHorarias: ZONAS_HORARIAS,
      modoPruebaFijado: deps.ajustes.modoPruebaFijado(),
      efectivo: {
        nombreNegocio: deps.ajustes.nombreNegocio(),
        soloNumeros: deps.ajustes.soloNumeros(),
        supervisor: p.avisarA,
        horario: { inicio: p.horaInicio, fin: p.horaFin, dias: p.diasPermitidos, timezone: p.timezone },
        ritmo: {
          perfil: p.perfil,
          maxPorMinuto: p.maxPorMinuto,
          maxPorHora: p.maxPorHora,
          pausaMinSeg: Math.round(p.pausaMinMs / 1000),
          pausaMaxSeg: Math.round(p.pausaMaxMs / 1000),
          nuevosContactosPorDia: p.nuevosContactosPorDia,
          maxPorContactoDia: p.maxPorContactoDia,
          separacionContactoMin: Math.round(p.separacionContactoMs / 60_000),
        },
        humanizar: p.humanizar,
        autoPausa: p.autoPausa,
      },
    };
  });

  app.post('/admin/ajustes', async (request, reply) => {
    if (!deps.ajustes) return reply.code(404).send({ error: 'los ajustes generales no estan activos en este arranque' });
    if (request.usuario?.rol !== 'admin' || request.usuario.porToken) {
      return reply.code(403).send({ error: 'solo un administrador cambia los ajustes generales' });
    }
    const patch = ajustesGeneralesPatchSchema.parse(request.body ?? {});
    const guardado = await deps.ajustes.guardar(patch);
    // El horario nuevo vale ya: lo frenado hasta la apertura vieja sale ahora.
    if (patch.horario || patch.zonaHoraria !== undefined) await alCambiarHorario(repos);
    return { ok: true, guardado };
  });

  app.delete('/admin/ajustes', async (request, reply) => {
    if (!deps.ajustes) return reply.code(404).send({ error: 'los ajustes generales no estan activos en este arranque' });
    if (request.usuario?.rol !== 'admin' || request.usuario.porToken) {
      return reply.code(403).send({ error: 'solo un administrador cambia los ajustes generales' });
    }
    return { ok: true, guardado: await deps.ajustes.restablecer() };
  });

  /** Si hoy toca escribir por el dia (los domingos, de fabrica, no). La pantalla de pedidos lo pregunta. */
  app.get('/admin/ajustes/hoy', async () => {
    const p = politicaVigente();
    const ahora = new Date();
    const { dia } = horaLocal(ahora, p.timezone);
    return { tocaHoy: p.diasPermitidos.length === 0 || p.diasPermitidos.includes(dia), dia: NOMBRES_DIA[dia], fecha: fechaDelNegocio(ahora, p.timezone) };
  });

  /** «Enviar aunque sea domingo»: solo hoy (fecha del negocio). Mañana vuelve la regla de los dias. */
  app.post('/admin/ajustes/escribir-hoy', async (_request, reply) => {
    if (!deps.ajustes) return reply.code(404).send({ error: 'los ajustes generales no estan activos en este arranque' });
    const p = politicaVigente();
    const fecha = fechaDelNegocio(new Date(), p.timezone);
    await deps.ajustes.guardar({ horario: { diaExtra: fecha } });
    // Lo que esperaba «al dia siguiente» sale ya.
    await alCambiarHorario(repos);
    return { ok: true, fecha, detalle: 'Listo: hoy se escribe a los clientes aunque sea ' + NOMBRES_DIA[horaLocal(new Date(), p.timezone).dia] + '.' };
  });

  // --- respuestas rapidas del chat ("/atajo") --------------------------------

  // `comandos`: atajos fijos que no se le mandan al cliente, los ejecuta el sistema («/cambio»).
  app.get('/admin/chat/atajos', async () => ({ atajos: deps.ajustes?.atajos() ?? ATAJOS_POR_DEFECTO, deFabrica: !deps.ajustes || deps.ajustes.actual().atajos === null, comandos: COMANDOS_CHAT }));

  app.post('/admin/chat/atajos', async (request, reply) => {
    if (!deps.ajustes) return reply.code(404).send({ error: 'los ajustes generales no estan activos en este arranque' });
    if (request.usuario?.rol !== 'admin' || request.usuario.porToken) return reply.code(403).send({ error: 'solo un administrador cambia las respuestas rapidas' });
    const body = z.object({ atajos: z.array(z.object({ atajo: z.string(), texto: z.string(), sticker: z.string().nullable().optional() })).max(50).nullable() }).parse(request.body ?? {});
    const guardado = await deps.ajustes.guardar({ atajos: body.atajos });
    return { ok: true, atajos: guardado.atajos ?? ATAJOS_POR_DEFECTO, deFabrica: guardado.atajos === null };
  });

  // --- avisos: lo que espera a una persona, para la campana de arriba -----

  /** Ligero a proposito: se consulta cada medio minuto desde todas las pantallas. */
  app.get('/admin/avisos', async () => {
    const [esperando, requierenPersona, estado] = await Promise.all([
      repos.messages.contarEsperandoRespuesta(),
      repos.rutas.contarSolicitudes({ requiereHumano: true }),
      repos.numberState.get(phoneNumberId()),
    ]);
    const avisos: Array<{ tipo: string; nivel: 'info' | 'warn' | 'bad'; texto: string; href: string; n?: number }> = [];
    // El plan va el primero: si esta vencido, explica por que lo demas esta parado.
    const avisoPlan = deps.plan?.estado().aviso ?? null;
    if (avisoPlan) avisos.push({ tipo: 'plan', nivel: avisoPlan.nivel, texto: avisoPlan.texto, href: '/panel#configuracion' });
    const conexion = await estadoConexion(fuentesConexion);
    const caidas = conexion.lineas.filter((l) => !l.conectada);
    const vivas = conexion.lineas.filter((l) => l.conectada);
    if (!conexion.configurado) avisos.push({ tipo: 'sin_configurar', nivel: 'bad', texto: 'WhatsApp sin conectar: no sale ni entra nada', href: '/setup' });
    else if (!conexion.conectado) avisos.push({ tipo: 'desconectado', nivel: 'bad', texto: 'WhatsApp desconectado: vuelve a vincular el teléfono', href: '/setup' });
    else if (caidas.length && vivas.length) {
      // Con alguna viva NO es «WhatsApp desconectado»: cada chat sale por su linea, y si esa cae, por otra viva.
      avisos.push({
        tipo: 'linea_caida',
        nivel: 'warn',
        texto: `${caidas.length === 1 ? 'Caída la línea' : 'Caídas las líneas'} ${nombrarLineas(caidas)}. Siguen activas ${nombrarLineas(vivas)}: cada chat sale por su número y, si el suyo está caído, por otro activo.`,
        href: '/setup',
      });
    }
    if (estado.paused) avisos.push({ tipo: 'pausado', nivel: 'warn', texto: `Envíos pausados${estado.pausedReason ? ': ' + estado.pausedReason : ''}`, href: '/panel#estado' });
    const nivel = estado.nivel ?? 'verde';
    if (nivel === 'rojo') avisos.push({ tipo: 'riesgo', nivel: 'bad', texto: 'El número está en rojo: todo pausado hasta que mejore', href: '/panel#salud' });
    else if (nivel === 'naranja') avisos.push({ tipo: 'riesgo', nivel: 'warn', texto: 'El número está en naranja: solo sale lo imprescindible', href: '/panel#salud' });
    else if (nivel === 'amarillo') avisos.push({ tipo: 'riesgo', nivel: 'info', texto: 'El número está en amarillo: el marketing va más lento', href: '/panel#salud' });
    if (esperando > 0) avisos.push({ tipo: 'chats', nivel: 'info', texto: `${esperando} ${esperando === 1 ? 'conversación' : 'conversaciones'} espera${esperando === 1 ? '' : 'n'} respuesta`, href: '/chat', n: esperando });
    // BAJA o «borren mis datos»: el sistema no lo hace solo, lo atiende una persona desde Chats.
    const privacidad = await repos.privacidad?.contarPendientes().catch(() => 0) ?? 0;
    if (privacidad > 0) {
      avisos.push({
        tipo: 'privacidad',
        nivel: 'bad',
        texto: `${privacidad} cliente${privacidad === 1 ? '' : 's'} pidi${privacidad === 1 ? 'ó' : 'eron'} la baja o borrar sus datos: atiéndelo${privacidad === 1 ? '' : 's'} en Chats`,
        href: '/chat?filtro=privacidad',
        n: privacidad,
      });
    }
    // Las entregas del dia: lo que necesita a alguien, GSG sin conectar, ningun motorizado.
    const modoGsg = (deps.ajustes?.modo() ?? 'gsg') === 'gsg';
    if (deps.entregas) {
      const r = await (deps.entregas.resumenAvisos ? deps.entregas.resumenAvisos() : deps.entregas.resumen()).catch(() => null);
      if (r) {
        // «Revisar y confirmar antes de enviar»: lo que llegó de GSG no sale hasta que alguien lo confirma.
        const pc = r.porConfirmarEnvio;
        if (pc && pc.total > 0) avisos.push({ tipo: 'por_confirmar_envio', nivel: 'warn', texto: `${pc.aviso}. Confírmalos para enviar`, href: '/numeros', n: pc.total });
        // «Hay que mirar» (Hoy): los pedidos trabados, uno por caso.
        const porTipo = new Map<TipoAlertaHoy, number>();
        for (const a of r.alertas ?? []) porTipo.set(a.tipo, (porTipo.get(a.tipo) ?? 0) + 1);
        for (const [tipo, cuantas] of porTipo) avisos.push({ tipo: `hay_que_mirar_${tipo}`, nivel: 'bad', texto: `Hay que mirar: ${TITULO_ALERTA[tipo](cuantas)}`, href: '/hoy', n: cuantas });
        const n = r.cifras.incidencia ?? 0;
        if (n > 0) avisos.push({ tipo: 'entregas', nivel: 'warn', texto: `${n} pedido${n === 1 ? '' : 's'} de hoy necesita${n === 1 ? '' : 'n'} a alguien`, href: '/hoy', n });
        if (r.cierrePendiente > 0) avisos.push({ tipo: 'cierre', nivel: 'info', texto: `${r.cierrePendiente} pedido${r.cierrePendiente === 1 ? '' : 's'} de ayer sigue${r.cierrePendiente === 1 ? '' : 'n'} sin cerrar`, href: '/hoy', n: r.cierrePendiente });
        if (r.gsg && !r.gsg.conectada) avisos.push({ tipo: 'gsg', nivel: 'info', texto: 'GSG no está conectado: los pedidos del día no entran solos', href: '/hoy' });
        if (r.gsgCola && r.gsgCola.fallido > 0) avisos.push({ tipo: 'gsg_cola', nivel: 'warn', texto: `${r.gsgCola.fallido} reporte${r.gsgCola.fallido === 1 ? '' : 's'} que GSG no aceptó`, href: '/hoy', n: r.gsgCola.fallido });
      }
    }
    // La bandeja de mensajes de GSG (11/12): lo que GSG mando para un cliente no sale hasta que alguien lo envia.
    if (repos.mensajesGsgRetenidos) {
      const n = (await repos.mensajesGsgRetenidos.contar().catch(() => null))?.pendiente ?? 0;
      if (n > 0) avisos.push({ tipo: 'mensajes_gsg', nivel: 'warn', texto: `${n} mensaje${n === 1 ? '' : 's'} de GSG espera${n === 1 ? '' : 'n'} a que lo${n === 1 ? '' : 's'} envíes al cliente`, href: '/mensajes-gsg', n });
    }
    // Lo que GSG mando y no se pudo leer, y el cierre del dia con lo de aqui
    // (src/rutas/gsg-extras.ts): un 422 silencioso es un pedido perdido.
    try {
      const extras = (deps.conexionGsg ?? conexionGsgVigente())?.extras;
      if (extras) {
        const descartes = extras.descartesDeHoy().lista.length;
        if (descartes > 0) avisos.push({ tipo: 'gsg_descartes', nivel: 'warn', texto: `${descartes} pedido${descartes === 1 ? '' : 's'} de GSG no se pudo${descartes === 1 ? '' : 'ieron'} leer`, href: '/conexion-gsg', n: descartes });
        const cuadre = extras.ultimoCuadre();
        if (cuadre && !cuadre.ok) {
          const abiertas = cuadre.abiertas.length;
          avisos.push({ tipo: 'gsg_cuadre', nivel: 'warn', texto: `El día ${cuadre.dia} tiene ${abiertas} pedido${abiertas === 1 ? '' : 's'} sin cerrar`, href: '/conexion-gsg', n: abiertas });
        }
      }
    } catch {
      // sin conexion con GSG no hay nada que avisar
    }
    // Los procesos: quien necesita a una persona (una captura por validar, una consulta ajena, alguien que no pudo).
    if (repos.procesos) {
      const cifras = await repos.procesos.cifras().catch(() => ({}) as Record<string, number>);
      const n = cifras.persona ?? 0;
      if (n > 0) avisos.push({ tipo: 'procesos', nivel: 'warn', texto: `${n} persona${n === 1 ? '' : 's'} de tus procesos necesita${n === 1 ? '' : 'n'} a alguien`, href: '/personas?filtro=persona', n });
    }
    if (requierenPersona > 0) avisos.push({ tipo: 'reparto', nivel: 'warn', texto: `${requierenPersona} caso${requierenPersona === 1 ? '' : 's'} del reparto necesita${requierenPersona === 1 ? '' : 'n'} una persona`, href: modoGsg ? '/hoy' : '/rutas', n: requierenPersona });
    // La IA que falla tres veces seguidas es una clave vencida o un proveedor caido: el asistente se queda callado sin que se note.
    // Se acabó el saldo de la IA (o la clave no vale): contestan las respuestas automáticas, hay que recargar.
    const saldoIa = deps.ia?.activa() ? (deps.ia.avisoSaldo?.() ?? null) : null;
    if (saldoIa) avisos.push({ tipo: 'ia_saldo', nivel: 'bad', texto: saldoIa.texto, href: '/panel#ia' });
    else if (deps.ia?.activa()) {
      const usoIa = deps.ia.uso();
      if (usoIa.fallosSeguidos >= 3) avisos.push({ tipo: 'ia_fallos', nivel: 'bad', texto: `El asistente IA falló ${usoIa.fallosSeguidos} veces seguidas${usoIa.ultimoFallo ? ` (${usoIa.ultimoFallo.detalle.slice(0, 80)})` : ''}: revisa la clave o el servicio`, href: '/panel#ia', n: usoIa.fallosSeguidos });
    }
    // Lo que vigila "Que todo funcione": se avisa aqui para que no haga falta abrir esa pantalla.
    if (deps.fiabilidad) {
      const f = await deps.fiabilidad.estado().catch(() => null);
      if (f) {
        if (f.vigilante.necesitaQr) avisos.push({ tipo: 'qr', nivel: 'bad', texto: 'El teléfono cerró la sesión de WhatsApp: hay que escanear el QR otra vez', href: '/setup' });
        if (!f.cupo.alcanza) avisos.push({ tipo: 'cupo', nivel: 'warn', texto: `El número no alcanza para los pedidos de hoy: hacen falta ${f.cupo.necesitan} mensajes y pueden salir ${f.cupo.puedenSalir}`, href: '/fiabilidad', n: f.cupo.necesitan - f.cupo.puedenSalir });
        if (f.humo.ultima && !f.humo.ultima.ok) avisos.push({ tipo: 'humo', nivel: 'warn', texto: `La prueba de la mañana falló: ${f.humo.ultima.pasos.filter((p) => !p.ok && !p.omitido).map((p) => p.nombre).join(', ') || 'revisa el detalle'}`, href: '/fiabilidad' });
        if (f.copia.ultima && !f.copia.ultima.ok) avisos.push({ tipo: 'copia', nivel: 'warn', texto: 'La última copia de seguridad falló', href: '/fiabilidad' });
      }
    }
    const pedidosNuevos = (await repos.pedidos.contarPorEstado().catch(() => ({}) as Record<string, number>)).nuevo ?? 0;
    if (pedidosNuevos > 0) avisos.push({ tipo: 'pedidos', nivel: 'warn', texto: `${pedidosNuevos} pedido${pedidosNuevos === 1 ? '' : 's'} del chat espera${pedidosNuevos === 1 ? '' : 'n'} confirmación`, href: '/panel#pedidos', n: pedidosNuevos });
    // Un webhook que se apago solo es un sistema que dejo de enterarse de lo que pasa.
    const apagados = (await repos.webhooks.listar().catch(() => [])).filter((w) => !w.activo && w.motivoPausa);
    if (apagados.length) avisos.push({ tipo: 'webhooks', nivel: 'warn', texto: `${apagados.length} webhook${apagados.length === 1 ? '' : 's'} apagado${apagados.length === 1 ? '' : 's'} por fallos: ${apagados.map((w) => w.descripcion || w.url).join(', ')}`, href: '/panel#integraciones', n: apagados.length });
    return { total: avisos.length, avisos, generadoEn: new Date(), plan: avisoPlan };
  });

  /** El plan de esta tienda, para la pantalla de configuracion. */



  // --- el inicio del panel: un vistazo a todo -----------------------------

  /**
   * Lo que se ve nada mas entrar: cifras de hoy, la semana, el semaforo del
   * numero, lo que espera a una persona. Cada pieza sale de un repo que ya
   * existe; aqui solo se juntan para que la pantalla haga una peticion.
   */
  app.get('/admin/resumen', async () => {
    const ahora = new Date();
    const inicioHoy = new Date(ahora);
    inicioHoy.setHours(0, 0, 0, 0);
    const hace7 = new Date(inicioHoy.getTime() - 6 * 24 * 60 * 60 * 1000);

    const [hoy, entrantesHoy, actividad, esperando, sinLeer, estado, cifrasReparto, requierenPersona, lotes, contactos, usuarios, plantillas] =
      await Promise.all([
        repos.deliveries.resumenDesde(inicioHoy),
        repos.messages.contarEntrantesDesde(inicioHoy),
        repos.messages.actividadPorDia(hace7),
        repos.messages.contarEsperandoRespuesta(),
        repos.messages.unreadTotal(),
        repos.numberState.get(phoneNumberId()),
        repos.rutas.cifrasPorEstado(),
        repos.rutas.contarSolicitudes({ requiereHumano: true }),
        repos.rutas.listarLotes(20, 0),
        repos.contacts.list({ limit: 1, offset: 0 }),
        repos.usuarios.contar(),
        repos.templates.list(),
      ]);

    // Siete dias seguidos, con ceros donde no hubo nada.
    const semana: Array<{ dia: string; entrantes: number; salientes: number }> = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(hace7.getTime() + i * 24 * 60 * 60 * 1000);
      const clave = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      const fila = actividad.find((a) => a.dia === clave);
      semana.push({ dia: clave, entrantes: fila?.entrantes ?? 0, salientes: fila?.salientes ?? 0 });
    }

    const politica = politicaVigente();
    // Las entregas del dia (GSG): en modo gsg es lo primero que se ve.
    const resumenEntregas = deps.entregas
      ? await (deps.entregas.resumenAvisos ? deps.entregas.resumenAvisos() : deps.entregas.resumen()).catch(() => null)
      : null;
    const entregasHoy = resumenEntregas
      ? {
          dia: resumenEntregas.dia,
          total: resumenEntregas.cifras.total,
          faltaUbicacion: resumenEntregas.cifras.faltaUbicacion,
          faltaConfirmacion: resumenEntregas.cifras.faltaConfirmacion,
          enCamino: resumenEntregas.cifras.enCamino,
          entregadas: resumenEntregas.cifras.entregada,
          incidencia: resumenEntregas.cifras.incidencia,
          canceladas: resumenEntregas.cifras.cancelada,
          gsgConectada: resumenEntregas.gsg?.conectada ?? false,
          gsgDescripcion: resumenEntregas.gsg?.descripcion ?? 'sin conexión',
          ultimoCierre: resumenEntregas.ultimoCierre,
          cierrePendiente: resumenEntregas.cierrePendiente,
        }
      : null;
    return {
      generadoEn: ahora,
      entregas: entregasHoy,
      // El aviso de «se acabó el saldo de tu IA» (la línea roja de estado de Inicio).
      iaSaldo: deps.ia?.activa() ? (deps.ia.avisoSaldo?.() ?? null) : null,
      hoy: {
        enviados: hoy.enviados,
        entregados: hoy.entregados,
        leidos: hoy.leidos,
        fallidos: hoy.fallidos,
        entrantes: entrantesHoy,
        cupo: dailyCapFor(estado.warmupStartedOn, ahora, politica.warmup),
        usados: await repos.counters.totalForDay(phoneNumberId(), ahora),
      },
      semana,
      numero: {
        conectado: algunaLineaConectada(fuentesConexion),
        configurado: algunaLineaConfigurada(fuentesConexion),
        calidad: estado.quality,
        pausado: estado.paused,
        motivoPausa: estado.pausedReason,
        nivel: estado.nivel ?? 'verde',
        motivos: estado.motivos ?? [],
        factor: deps.salud?.factor() ?? 1,
      },
      chats: { sinLeer, esperandoRespuesta: esperando },
      reparto: {
        cifras: cifrasReparto,
        requierenPersona,
        lotesEnMarcha: lotes.filter((l) => l.estado === 'enviando').length,
        lotesRecientes: lotes.slice(0, 5).map((l) => ({ id: l.id, nombre: l.nombre, estado: l.estado, total: l.total, cifras: l.cifras, createdAt: l.createdAt })),
      },
      contactos: contactos.total,
      // Para la lista de "primeros pasos" del inicio: que esta hecho y que no.
      primerosPasos: {
        proveedor: providerOf(settings.current()),
        conectado: algunaLineaConectada(fuentesConexion),
        usuarios,
        plantillas: plantillas.length,
        contactos: contactos.total,
        lotes: lotes.length,
        // El asistente de IA: null si este arranque no lo tiene.
        ia: deps.ia ? deps.ia.activa() : null,
        iaDisponible: Boolean(deps.ia),
        // Cuantas lecciones tiene en uso (null si este arranque no tiene entrenamiento).
        lecciones: deps.entrenamiento ? deps.entrenamiento.cargadas() : null,
        // Lo que GSGchat necesita para arrancar (modo gsg): motorizados, y de donde salen los pedidos.
        modo: deps.ajustes?.modo() ?? 'gsg',
        gsg: resumenEntregas?.gsg ? (resumenEntregas.gsg.conectada ? (resumenEntregas.gsg.modo === 'simulador' ? 'simulador' : 'real') : 'ninguna') : null,
        entregasHoy: resumenEntregas ? resumenEntregas.cifras.total : null,
        supervisor: Boolean(deps.ajustes?.supervisor() || config.RUTAS_SUPERVISOR),
      },
    };
  });

  // --- salud del numero: lo primero que hay que mirar cada dia ----------
  const politicaVigente = (): Politica =>
    deps.politica?.() ??
    politicaDesdeConfig(config, providerOf(settings.current()) === 'cloud' ? 'cloud' : 'no_oficial');

  app.get('/admin/health', async () => {
    const state = await repos.numberState.get(phoneNumberId());
    const now = new Date();
    const politica = politicaVigente();
    const cap = dailyCapFor(state.warmupStartedOn, now, politica.warmup);
    return {
      // Que version corre (ver src/version.ts): para saber si ya se desplego la nueva.
      version: VERSION,
      number: state,
      dailyCap: cap,
      sentToday: await repos.counters.totalForDay(phoneNumberId(), now),
      queue: await queue.counts(),
      configured: settings.isConfigured(),
      missing: settings.missing(),
      salud: deps.salud && !politica.soloRitmo
        ? { nivel: state.nivel ?? 'verde', factor: deps.salud.factor(), motivos: state.motivos ?? [] }
        : null,
      // Lo que Meta cambia con fecha (solo con la API oficial). Ver src/whatsapp/avisos-meta.ts.
      avisosMeta: avisosDeMeta({ ahora: now, proveedor: providerOf(settings.current()), graphVersion: settings.current().graphVersion, hechos: deps.ajustes?.actual().meta ?? {} }),
    };
  });

  // --- salud del numero: lo que mira el monitor y por que frena ---------
  app.get('/admin/salud', async (_request, reply) => {
    if (politicaVigente().soloRitmo) return reply.code(410).send({ error: 'El control de salud de la cuenta fue retirado.' });
    if (!deps.salud) return reply.code(404).send({ error: 'el monitor de salud no esta activo en este arranque' });
    return deps.salud.snapshot();
  });

  /** Recalcular ahora, sin esperar al minuto. */
  app.post('/admin/salud/evaluar', async (_request, reply) => {
    if (politicaVigente().soloRitmo) return reply.code(410).send({ error: 'El control de salud de la cuenta fue retirado.' });
    if (!deps.salud) return reply.code(404).send({ error: 'el monitor de salud no esta activo en este arranque' });
    const riesgo = await deps.salud.evaluar();
    return { ok: true, riesgo };
  });

  /** Una persona levanta la pausa automatica; se vuelve despacio (rampa). */
  app.post('/admin/salud/reanudar', async (request, reply) => {
    if (politicaVigente().soloRitmo) return reply.code(410).send({ error: 'Usa la pausa manual de envíos; ya no existe la rampa de salud.' });
    if (!deps.salud) return reply.code(404).send({ error: 'el monitor de salud no esta activo en este arranque' });
    const body = z.object({ motivo: z.string().max(200).optional() }).parse(request.body ?? {});
    await deps.salud.reanudar(body.motivo?.trim() || 'desde el panel');
    await queue.resume();
    return { ok: true, snapshot: await deps.salud.snapshot() };
  });

  /** Levantar la supresion de un contacto a mano (p. ej. ya instalo WhatsApp). */
  app.post('/admin/salud/contactos/levantar', async (request) => {
    const body = z.object({ phone: phoneSchema }).parse(request.body);
    await repos.contacts.levantarSupresion(body.phone);
    await deps.salud?.registrarEvento('supresion', 'LEVANTADA', `${body.phone}: a mano desde el panel`);
    return { ok: true };
  });

  /**
   * Pide a Meta la calidad y el tier reales del numero. Los webhooks solo
   * avisan de cambios: si el numero ya estaba en amarillo antes de suscribir
   * el webhook, esta es la unica forma de enterarse.
   */
  app.post('/admin/number/sync', async () => {
    const info = await wa.getPhoneNumber();
    const id = phoneNumberId();
    const quality = info.qualityRating;
    if (quality === 'GREEN' || quality === 'YELLOW' || quality === 'RED') {
      await repos.numberState.setQuality(id, quality);
    }
    await repos.numberState.setTier(id, info.messagingLimitTier || null);
    return { number: await repos.numberState.get(id), info };
  });

  app.post('/admin/pause', async (request) => {
    const body = z.object({ paused: z.boolean(), reason: z.string().optional() }).parse(request.body);
    await repos.numberState.setPaused(phoneNumberId(), body.paused, body.reason);
    if (body.paused) await queue.pause();
    else await queue.resume();
    return { ok: true };
  });

  // --- plantillas -------------------------------------------------------
  app.get('/admin/templates', async () => repos.templates.list());

  /** El catalogo local con su lint y, si ya esta en Meta, su estado. */
  /** Una plantilla del registro como la ve el linter y el push a Meta. */
  const comoCatalogo = (t: Awaited<ReturnType<typeof repos.templates.list>>[number]): CatalogTemplate => ({
    name: t.name,
    language: t.language,
    category: t.category,
    body: t.body ?? '',
    variables: t.variablesDoc?.length ? t.variablesDoc : Array.from({ length: t.variables }, (_, i) => `variable ${i + 1}`),
    footer: t.footer ?? undefined,
  });

  app.get('/admin/templates/catalog', async () => {
    const local = await repos.templates.list();
    const delCatalogo = CATALOG.map((template) => ({
      ...template,
      propia: false,
      issues: lintTemplate(template),
      registry:
        local.find((t) => t.name === template.name && t.language === template.language) ?? null,
    }));
    // Las propias, creadas desde el panel, se listan igual: con su lint y su estado.
    const propias = local
      .filter((t) => t.propia)
      .map((t) => ({ ...comoCatalogo(t), propia: true, issues: lintTemplate(comoCatalogo(t)), registry: t }));
    return [...delCatalogo, ...propias];
  });

  /**
   * Crear o editar una plantilla propia desde el panel.
   *
   * Con la API oficial queda PENDING hasta que se suba y Meta la apruebe;
   * con un cliente no oficial no hay a quien pedir permiso y queda APPROVED
   * en el acto (se manda como texto con las variables sustituidas). Nunca
   * se guarda con errores de lint: una plantilla rechazada es tiempo perdido.
   */
  const propiaSchema = z.object({
    name: z
      .string()
      .trim()
      .min(3)
      .max(120)
      .regex(/^[a-z0-9_]+$/, 'solo minusculas, numeros y guion bajo (asi lo exige Meta)'),
    language: z.string().trim().min(2).max(10).default('es'),
    category: z.enum(['MARKETING', 'UTILITY', 'AUTHENTICATION']).default('UTILITY'),
    body: z.string().trim().min(10).max(1024),
    /** Que significa cada {{n}}, en orden. */
    variables: z.array(z.string().trim().min(1).max(80)).max(10).default([]),
    footer: z.string().trim().max(60).optional(),
  });

  app.post('/admin/templates', async (request, reply) => {
    const body = propiaSchema.parse(request.body ?? {});
    const cuantas = countVariables(body.body);
    if (body.variables.length !== cuantas) {
      return reply.code(400).send({
        error: `El cuerpo tiene ${cuantas} variable(s) y se describieron ${body.variables.length}: describe cada {{n}} en orden.`,
      });
    }
    if (CATALOG.some((t) => t.name === body.name && t.language === body.language)) {
      return reply.code(400).send({ error: 'Ese nombre es de una plantilla del catalogo: elige otro.' });
    }
    const existente = await repos.templates.get(body.name, body.language);
    if (existente && !existente.propia) {
      return reply.code(400).send({ error: 'Esa plantilla vino de Meta, no se edita desde aqui.' });
    }
    const catalogo: CatalogTemplate = {
      name: body.name,
      language: body.language,
      category: body.category,
      body: body.body,
      variables: body.variables,
      footer: body.footer,
    };
    const issues = lintTemplate(catalogo);
    if (hasErrors(issues)) {
      return reply.code(400).send({ error: 'La plantilla tiene errores que Meta rechazaria.', issues });
    }
    const esCloud = providerOf(settings.current()) === 'cloud';
    await repos.templates.upsert({
      name: body.name,
      language: body.language,
      category: body.category,
      // Editar una plantilla ya aprobada por Meta la deja pendiente otra vez:
      // lo aprobado fue el texto anterior.
      status: esCloud ? 'PENDING' : 'APPROVED',
      quality: existente?.quality ?? null,
      variables: cuantas,
      body: body.body,
      propia: true,
      variablesDoc: body.variables,
      footer: body.footer ?? null,
    });
    return { ok: true, template: await repos.templates.get(body.name, body.language), issues, subirAMeta: esCloud };
  });

  app.delete<{ Params: { name: string; language: string } }>('/admin/templates/:name/:language', async (request, reply) => {
    const borrada = await repos.templates.remove(request.params.name, request.params.language);
    if (!borrada) return reply.code(400).send({ error: 'Solo se borran las plantillas propias, y esa no lo es (o no existe).' });
    return { ok: true };
  });

  app.post('/admin/templates/sync', async () => {
    // Con la principal por QR y una línea de API, a Meta se le pregunta por la
    // línea: la conexión de QR solo devolvería el catálogo interno del sistema.
    const deMeta = await clienteDeMeta({ settings, wa, lineas: deps.lineas, registro: deps.registroClientes }).catch(() => null);
    const templates = deMeta ? await syncTemplates(deMeta, repos, { marcarAusentes: true }) : await syncTemplates(wa, repos);
    return { synced: templates.length, templates, deMeta: Boolean(deMeta) };
  });

  app.post('/admin/templates/push', async (request, reply) => {
    const body = z.object({ names: z.array(z.string()).optional() }).parse(request.body ?? {});
    // Las propias se suben igual que las del catalogo.
    const propias = (await repos.templates.list()).filter((t) => t.propia).map(comoCatalogo);
    const todas = [...CATALOG, ...propias];
    const selected = body.names?.length ? todas.filter((t) => body.names!.includes(t.name)) : todas;
    if (!selected.length) {
      return reply.code(400).send({ error: 'ninguna de esas plantillas esta en el catalogo' });
    }
    const results = await pushTemplates(wa, repos, selected);
    return { results, ok: results.every((r) => r.ok) };
  });

  // --- campanas: por goteo y con canario. Ver src/campanas/goteo.ts -----


  /** Lista con conteo por estado de entrega y de destinatarios. */


  /** Pausar, reanudar o parar del todo una campana. */


  /** Un tick del goteo ahora mismo, sin esperar al ticker. */






  // --- entregas: cada intento, salga o no ---------------------------------
  app.get('/admin/deliveries', async (request, reply) => {
    const query = pageSchema
      .extend({
        status: z
          .enum(['queued', 'sent', 'delivered', 'read', 'failed', 'blocked_by_gate'])
          .optional(),
        campaignId: z.string().optional(),
        phone: z.string().optional(),
      })
      .parse(request.query ?? {});
    return responderLectura(request, reply, await repos.deliveries.listRecent({
      ...query,
      phone: query.phone ? normalizePhone(query.phone) : undefined,
    }));
  });

  /** El historial entero (con los mismos filtros) para Excel. */
  app.get('/admin/deliveries.csv', async (request, reply) => {
    const query = z
      .object({
        status: z.enum(['queued', 'sent', 'delivered', 'read', 'failed', 'blocked_by_gate']).optional(),
        campaignId: z.string().optional(),
        phone: z.string().optional(),
      })
      .parse(request.query ?? {});
    const items = await repos.deliveries.listRecent({ ...query, phone: query.phone ? normalizePhone(query.phone) : undefined, limit: 5000, offset: 0 });
    const csv = aCsvCon(
      [
        ['fecha', (d) => d.sentAt ?? d.queuedAt],
        ['telefono', (d) => d.phone],
        ['nombre', (d) => d.name],
        ['tipo', (d) => d.kind],
        ['plantilla', (d) => d.templateName],
        ['categoria', (d) => d.category],
        ['estado', (d) => d.status],
        ['error', (d) => (d.errorCode ? `${d.errorCode} ${d.errorTitle ?? ''}`.trim() : '')],
        ['campana', (d) => d.campaignName],
        ['entregado', (d) => d.deliveredAt],
      ],
      items,
    );
    return reply.type('text/csv; charset=utf-8').header('content-disposition', 'attachment; filename="historial-envios.csv"').send(csv);
  });

  // --- ubicaciones recibidas --------------------------------------------
  app.get('/admin/locations', async (request) => {
    const query = pageSchema.extend({ phone: z.string().optional() }).parse(request.query ?? {});
    return repos.locations.listRecent({
      ...query,
      phone: query.phone ? normalizePhone(query.phone) : undefined,
    });
  });

  // --- rastreo en vivo --------------------------------------------------


  /** Sesiones vigentes con sus enlaces regenerados y cuantos las miran. */




  // --- envios sueltos desde el panel ------------------------------------
  app.post('/admin/messages/text', async (request) => {
    const body = z.object({ phone: phoneSchema, text: z.string().min(1) }).parse(request.body);
    const outcome = await sender.send({
      phone: body.phone,
      kind: 'freeform',
      category: 'UTILITY',
      text: body.text,
    });
    return outcome;
  });

  /**
   * Acepta un link de mapa o unas coordenadas: el geo core saca lat/lng y se
   * manda el pin. Es la misma extraccion que corre sobre los mensajes
   * entrantes, asi que lo que se ve aqui es lo que hara el bot.
   */
  app.post('/admin/messages/location', async (request, reply) => {
    const body = z
      .object({ phone: phoneSchema, input: z.string().min(1), name: z.string().optional() })
      .parse(request.body);

    const result = await extractLocation(body.input, { bbox: config.bbox });
    if (!result.ok) {
      return reply.code(400).send({ error: `no se encontraron coordenadas: ${result.reason}`, result });
    }

    const outcome = await sender.send({
      phone: body.phone,
      kind: 'location',
      category: 'UTILITY',
      location: { latitude: result.lat, longitude: result.lng, name: body.name },
    });

    return { ...outcome, location: result };
  });

  /**
   * Un mensaje con botones de respuesta rapida.
   *
   * Es lo que usa la preventa para no obligar al cliente a escribir: pulsa y
   * la respuesta vuelve como si la hubiera tecleado. Donde WhatsApp no los
   * pinte, el cliente ve una lista numerada y responde con el numero.
   */
  app.post('/admin/messages/buttons', async (request) => {
    const body = z
      .object({
        phone: phoneSchema,
        body: z.string().min(1).max(1024),
        // WhatsApp no pinta mas de tres; pedir mas es pedir que se corten.
        buttons: z
          .array(z.object({ id: z.string().min(1).max(256), title: z.string().min(1).max(20) }))
          .min(1)
          .max(3),
      })
      .parse(request.body);

    return sender.send({
      phone: body.phone,
      kind: 'interactive',
      category: 'UTILITY',
      interactive: { body: body.body, buttons: body.buttons },
    });
  });

  app.post('/admin/messages/ask-location', async (request) => {
    const body = z
      .object({ phone: phoneSchema, text: z.string().optional() })
      .parse(request.body);

    return sender.send({
      phone: body.phone,
      kind: 'interactive',
      category: 'UTILITY',
      interactive: {
        body:
          body.text ??
          (providerOf(settings.current()) === 'cloud' || config.WHATSAPP_NATIVE_BUTTONS
            ? 'Comparte tu ubicación con el botón de aquí abajo, por favor.'
            : '¿Nos compartes tu ubicación, por favor? Desde el clip 📎 → Ubicación → Enviar tu ubicación actual.'),
        locationRequest: true,
      },
    });
  });

  /** Extractor de coordenadas expuesto tal cual; no envia nada. */
  app.post('/admin/geo/extract', async (request) => {
    const body = z.object({ input: z.string().min(1) }).parse(request.body);
    return extractLocation(body.input, { bbox: config.bbox });
  });

  // --- contactos --------------------------------------------------------
  app.get('/admin/contacts', async (request) => {
    const query = pageSchema
      .extend({
        q: z.string().max(120).optional(),
        state: z.enum(['all', 'opted_in', 'opted_out', 'pending']).default('all'),
        /**
         * ?sinUbicacion=1 : solo los que nunca mandaron el pin.
         *
         * Es la lista a la que hay que insistirle. En cuanto uno manda su
         * ubicacion desaparece de aqui solo.
         */
        sinUbicacion: z.coerce.boolean().optional(),
      })
      .parse(request.query ?? {});
    return repos.contacts.list(query);
  });

  /** Alta masiva con consentimiento: es el paso 6 de la puesta en marcha. */
  app.post('/admin/contacts/import', async (request, reply) => {
    const body = importSchema.parse(request.body);
    const entries = [...(body.contacts ?? []), ...(body.text ? parseContactLines(body.text) : [])];
    if (!entries.length) {
      return reply.code(400).send({ error: 'no llego ningun contacto valido' });
    }
    const imported = await repos.contacts.bulkOptIn(entries, body.source);
    return { imported, received: entries.length };
  });

  app.post('/admin/contacts/opt-in', async (request) => {
    const body = z
      .object({ phone: phoneSchema, source: z.string().min(1), name: z.string().optional() })
      .parse(request.body);
    await repos.contacts.upsertFromInbound(body.phone, body.name);
    await repos.contacts.setOptIn(body.phone, body.source);
    return { ok: true, contact: await repos.contacts.getByPhone(body.phone) };
  });

  // Borrar clientes que ya no se necesitan (los grupos nunca). Solo un
  // administrador; `soloContar` dice cuantos caerian antes de hacerlo.
  app.post('/admin/contacts/eliminar', async (request, reply) => {
    if (request.usuario?.rol !== 'admin') return reply.code(403).send({ error: 'Solo un administrador puede eliminar clientes.' });
    const body = z
      .object({
        ids: z.array(z.string().min(1)).max(5000).optional(),
        todos: z.boolean().optional(),
        inactivosDias: z.number().int().min(1).max(3650).optional(),
        soloContar: z.boolean().optional(),
      })
      .refine((b) => b.ids || b.todos, 'Di qué clientes: ids o todos.')
      .parse(request.body);
    const filtro = { ...(body.ids ? { ids: body.ids } : {}), ...(body.inactivosDias ? { inactivosDias: body.inactivosDias } : {}) };
    if (body.soloContar) return { cuantos: await repos.contacts.eliminar(filtro, true) };
    return { eliminados: await repos.contacts.eliminar(filtro) };
  });

  app.post('/admin/contacts/opt-out', async (request) => {
    const body = z.object({ phone: phoneSchema }).parse(request.body);
    const contacto = await repos.contacts.upsertFromInbound(body.phone);
    await repos.contacts.setOptOut(body.phone);
    // Si el cliente lo había pedido por WhatsApp, su solicitud queda atendida (antes que lo lento de abajo).
    await repos.privacidad?.atender(contacto.phone, 'baja', request.usuario?.nombre || request.usuario?.usuario || null, 'baja').catch(() => 0);
    // Si se le estaba pidiendo la ubicacion, el reparto deja de insistirle y
    // GSG se entera (la baja la da el equipo, no el cliente escribiendo BAJA).
    await atenderRespuestaDeRuta({ repos, gsg: deps.gsg ?? crearPuertoEnEspera(), salud: deps.salud }, contacto, { baja: true }).catch(() => undefined);
    return { ok: true, contact: await repos.contacts.getByPhone(body.phone) };
  });
}
