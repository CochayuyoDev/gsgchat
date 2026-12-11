/**
 * La regla del dueño en modo «Solo lo de GSG», puesta en la unica puerta por
 * la que se le escribe a un cliente (el sender):
 *
 *   «El único proceso de GSGchat es disparar mensajes. Una vez que la IA manda
 *   el mensaje de UBI REGISTRADA, ahí llega la IA: ya no vuelve a responder.
 *   Si el cliente pregunta algo, la IA no responde: deriva a un humano y dice
 *   que por este canal no se reciben consultas, y le da el número del
 *   motorizado. Si la IA pide la ubicación y el cliente pide otra cosa, igual.
 *   Si el cliente pregunta por qué le piden su ubicación, la IA explica por
 *   qué es necesaria. Hasta ahí llega la IA.»
 *
 * Dos cosas, para todo lo automatico (lo que escribe una persona a mano sale
 * siempre):
 *
 *  1. Con «Solo lo de GSG», ningun texto redactado por un modelo de IA le
 *     llega a un cliente, venga de donde venga (asistente, voz, fallbacks):
 *     con origen 'ia' solo salen los textos fijos (`textoFijo`). A un
 *     motorizado no le aplica.
 *  2. Con el ajuste «Después de UBI REGISTRADA, no escribirle más al cliente»
 *     (encendido de fabrica), un cliente que ya recibio UBI REGISTRADA o el
 *     cierre no recibe NADA mas por ese pedido: ni la pregunta SÍ/NO, ni la
 *     hora de llegada, ni «cerca», ni «entregado», ni recordatorios, ni
 *     stickers. El mensaje no sale pero quien lo mandaba lo da por hecho, asi
 *     que todo lo de dentro (el motorizado, los reportes a GSG) sigue igual.
 *
 * La regla nueva del dueño (10/10): ese silencio es para lo automatico, no
 * para el cliente que pregunta. Tras UBI REGISTRADA, la respuesta de la IA a
 * una consulta del cliente sobre su pedido (`consultaCliente`, ver
 * src/ia/consulta-pedido.ts) sale siempre: la redacta el modelo SOLO con el
 * contexto del pedido y se revisa en codigo antes de salir.
 */

import { randomUUID } from 'node:crypto';
import type { Sender, SendJob, SendOutcome } from '../outbound/sender.js';
import { esEtiquetaDeClasificador } from '../ia/consulta-pedido.js';
import { esComandoCambioUbicacion, type ResultadoComandoCambio } from './comando-cambio-ubicacion.js';

export interface PuertaReglaGsg {
  modoGsg(): boolean;
  reglaGsgActiva(): boolean;
  clienteEnSilencio(phone: string): Promise<boolean>;
  esMotorizado(phone: string): Promise<boolean>;
  atendidoPorPersona?(phone: string, quien?: string): Promise<number>;
  procederCambioUbicacion?(phone: string, quien: string): Promise<ResultadoComandoCambio>;
  /** Los ajustes de las entregas: de aqui sale si el filtro de mensajes de GSG esta encendido. */
  ajustes?(): { filtroMensajesGsg?: boolean };
}

/** Si el filtro de mensajes de GSG esta encendido. Sin entregas todavia, encendido: GSG no escribe. */
export function filtroMensajesGsgActivo(e: PuertaReglaGsg | null | undefined): boolean {
  return e?.ajustes?.().filtroMensajesGsg !== false;
}

export const MOTIVO_FILTRO_GSG = 'GSG no le escribe al cliente: manda los datos y GSGchat es el único que escribe (filtro de mensajes de GSG)';

/** Quién escribió el comando, para el historial del pedido. */
function quienEscribe(job: SendJob): string {
  if (job.emisor?.tipo === 'gsg') {
    const rol = job.emisor.rol ? `, ${job.emisor.rol}` : '';
    return `${job.autorNombre?.trim() || `el usuario ${job.emisor.usuarioId}`} (chat de GSG${rol})`;
  }
  return `${job.autorNombre?.trim() || 'una persona'} (chat del panel)`;
}

export interface OpcionesReglaGsg {
  /** Las entregas de la tienda (se crean despues del sender): null = todavia no. */
  entregas: () => PuertaReglaGsg | null | undefined;
  log?: (m: string, d?: Record<string, unknown>) => void;
}

const aMano = (job: SendJob): boolean => job.manual === true || job.origen === 'persona';

export function conReglaGsg(sender: Sender, opts: OpcionesReglaGsg): Sender {
  return {
    ...sender,
    async send(job: SendJob): Promise<SendOutcome> {
      const e = opts.entregas();
      // «proceder cambio de ubicación» (pedido del dueño, 08/11): escrito por
      // una persona en el chat del panel o en el de GSG, no se le manda al
      // cliente: el sistema toma su última ubicación. Lo del cliente nunca
      // pasa por aquí (entra por el webhook), así que él no puede dispararlo.
      // Va antes del filtro de mensajes de GSG: no es un mensaje al cliente.
      if (e?.procederCambioUbicacion && job.atiendePersona === true && job.kind === 'freeform' && esComandoCambioUbicacion(job.text)) {
        const r = await e.procederCambioUbicacion(job.phone, quienEscribe(job));
        opts.log?.('comando «proceder cambio de ubicación»', { phone: job.phone, resultado: r.resultado });
        return { ok: true, wamid: `comando:${randomUUID()}`, deliveryId: -1, comando: { nombre: 'cambio_ubicacion', ...r } };
      }
      // Filtro de mensajes de GSG (pedido del dueño, 10/12): lo que escribe un
      // usuario de GSG no sale al cliente, venga por la ruta que venga. La API
      // lo deja antes en la bandeja (src/api/v1/filtro-mensajes-gsg.ts); esto
      // es la red por si una puerta nueva se lo saltara.
      if (job.emisor?.tipo === 'gsg' && filtroMensajesGsgActivo(e)) {
        opts.log?.('filtro de mensajes de GSG: un mensaje escrito desde GSG no sale', { tracking: job.emisor.tracking });
        return { ok: false, blocked: true, code: 'filtro_gsg', reason: MOTIVO_FILTRO_GSG, deliveryId: -1 };
      }
      if (e && aMano(job) && !(await e.esMotorizado(job.phone).catch(() => false))) {
        // Una persona le escribe al cliente desde el panel: queda atendido.
        const r = await sender.send(job);
        if (r.ok) await e.atendidoPorPersona?.(job.phone, 'una persona desde el panel').catch(() => 0);
        return r;
      }
      // Una etiqueta de un clasificador («OTRA», «POR_QUE») nunca le llega a nadie, en ningún modo.
      if (!aMano(job) && job.origen === 'ia' && esEtiquetaDeClasificador(job.text ?? job.interactive?.body)) {
        opts.log?.('una etiqueta del clasificador iba a salir a un chat: no sale', { phone: job.phone, texto: (job.text ?? job.interactive?.body ?? '').slice(0, 30) });
        return { ok: false, blocked: true, code: 'regla_gsg', reason: 'una etiqueta del clasificador no es un mensaje', deliveryId: -1 };
      }
      if (!e || aMano(job) || !e.modoGsg()) return sender.send(job);
      // La respuesta a la consulta del cliente sobre su pedido: sale (regla del dueño, 10/10).
      if (job.consultaCliente === true && job.origen === 'ia') return sender.send(job);
      if (job.origen === 'ia' && !job.textoFijo && !(await e.esMotorizado(job.phone).catch(() => false))) {
        opts.log?.('regla del dueño: un texto del modelo no sale a un cliente en «Solo lo de GSG»', { phone: job.phone });
        return { ok: false, blocked: true, code: 'regla_gsg', reason: 'con «Solo lo de GSG» la IA no le escribe al cliente: solo salen los textos fijos', deliveryId: -1 };
      }
      if (!job.cierreTrasGracias && !job.avisoGsg && e.reglaGsgActiva() && (await e.clienteEnSilencio(job.phone).catch(() => false))) {
        opts.log?.('regla del dueño: tras UBI REGISTRADA (o el cierre) no se le escribe más al cliente', { phone: job.phone, que: (job.text ?? job.interactive?.body ?? job.kind).slice(0, 60) });
        return { ok: true, wamid: `silencio:${randomUUID()}`, deliveryId: -1 };
      }
      return sender.send(job);
    },
  };
}
