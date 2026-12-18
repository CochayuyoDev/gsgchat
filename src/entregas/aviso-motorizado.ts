/**
 * Aviso al cliente con los datos del motorizado (pedido del dueño, 10/12).
 *
 * El motorizado ya no le escribe al cliente. Cuando despacho de GSG da salida
 * al pedido, GSG manda el estado EN_DESPACHO con el motorizado por el webhook
 * de rutas (src/rutas-gsg) y GSGchat le escribe al cliente:
 *
 *   «¡Hola Ana! Tu pedido GSG-E-231471 ya lo tiene el motorizado. Te dejo sus
 *    datos: Kevin, número de contacto: +51 999 999 999. Llega hoy de 2 de la
 *    tarde a 6 de la noche.»  (el horario del pedido, o el general)
 *
 * Reglas:
 *  - Solo con EN_DESPACHO: GSG solo comparte datos de pedidos en despacho.
 *  - Solo con la ubicacion ya registrada (paso 11 del flujo acordado): si el
 *    cliente aun no la mando, no se le escribe y queda anotado por que.
 *  - Una vez por pedido. Si GSG cambia de motorizado, sale un aviso corregido;
 *    como mucho MAX_AVISOS_MOTORIZADO por pedido. El mismo motorizado otra vez
 *    no se repite.
 *  - Dentro de la ventana de 24 h sale como texto (el editable
 *    `avisoMotorizado`). Fuera, solo con la plantilla de Meta
 *    PLANTILLA_AVISO_MOTORIZADO aprobada; sin ella no se le escribe y queda
 *    anotado por que.
 *  - SALIDA_ANULADA (despacho anulo el «Check salida», 11/12): al cliente no se
 *    le escribe; la siguiente salida le vuelve a avisar (los avisos se cuentan
 *    desde la ultima anulacion), con un tope de MAX_AVISOS_MOTORIZADO_TOTAL.
 *  - El numero del motorizado no puede ser el del cliente.
 *  - Sale por el emisor de siempre: una ruta inactiva no deja salir nada. Va
 *    marcado `avisoGsg` para que la regla «después de UBI REGISTRADA no
 *    escribirle más» no lo trague: es justo despues de esa hora cuando llega.
 *  - Cada intento queda en la bitacora del pedido, salga o no, con el motivo.
 */
import type { Repos } from '../db/repos.js';
import type { Sender } from '../outbound/sender.js';
import type { Entrega } from './repo.js';
import { horaEnPalabras, horarioEnPalabras, telefonoEnPalabras, textoDe, type AjustesEntregas, type ContextoTexto } from './textos.js';

export const MAX_AVISOS_MOTORIZADO = 2;
/** Con salidas anuladas de por medio, como mucho estos avisos en toda la vida del pedido. */
export const MAX_AVISOS_MOTORIZADO_TOTAL = 4;
export const VENTANA_AVISO_MOTORIZADO_MS = 24 * 60 * 60 * 1000;
/** La plantilla de Meta para un cliente fuera de la ventana de 24 h: {{1}} nombre, {{2}} pedido, {{3}} motorizado, {{4}} su numero. */
export const PLANTILLA_AVISO_MOTORIZADO = 'aviso_motorizado';

export interface MotorizadoDespacho {
  nombre: string;
  /** Celular de 9 digitos, ya validado (ver leerMotorizado). */
  telefono: string;
}

export interface ResultadoAvisoMotorizado {
  enviado: boolean;
  /** true si ya se le habia avisado de ese mismo motorizado: no se repite. */
  sinCambios?: boolean;
  motivo: string;
}

export interface DepsAvisoMotorizado {
  repos: Repos;
  sender: Sender;
  ajustes: () => AjustesEntregas;
  negocio: () => string;
  ahora?: () => Date;
}

const FINALES = new Set(['entregada', 'terminada', 'cancelada']);
const nueve = (t: string | null | undefined): string => {
  const d = (t ?? '').replace(/\D/g, '');
  return d.length === 11 && d.startsWith('51') ? d.slice(2) : d;
};

/** El texto (el editable de Pedidos GSG o el de fabrica) con los datos de ese pedido y ese motorizado. */
export function textoAvisoMotorizado(e: Entrega, m: MotorizadoDespacho, ajustes: AjustesEntregas, negocio: string): string {
  const d = e.datosEnvio;
  const ctx: ContextoTexto = {
    nombre: e.nombre,
    pedido: e.datosEnvio?.tracking ?? e.referencia,
    negocio,
    motorizado: m.nombre,
    telefonoMotorizado: telefonoEnPalabras(m.telefono),
    // El horario que GSG mando para ese pedido; sin el, el general de los ajustes (lo pone textoDe).
    ...(d?.horarioEntregaDesde && d?.horarioEntregaHasta
      ? { desde: horaEnPalabras(d.horarioEntregaDesde), hasta: horaEnPalabras(d.horarioEntregaHasta), horario: horarioEnPalabras(d.horarioEntregaDesde, d.horarioEntregaHasta) }
      : {}),
  };
  return textoDe('avisoMotorizado', ajustes, ctx);
}

export async function avisarMotorizado(deps: DepsAvisoMotorizado, e: Entrega, m: MotorizadoDespacho): Promise<ResultadoAvisoMotorizado> {
  const ahora = deps.ahora ?? (() => new Date());
  const anotar = async (r: ResultadoAvisoMotorizado, extra: Record<string, unknown> = {}): Promise<ResultadoAvisoMotorizado> => {
    const texto = r.enviado
      ? `Se le avisó al cliente que su pedido lo tiene el motorizado ${m.nombre} (${telefonoEnPalabras(m.telefono)}).`
      : `No se le avisó al cliente del motorizado ${m.nombre}: ${r.motivo}`;
    await deps.repos.entregas
      .registrarEvento(e.id, 'nota', texto, { avisoMotorizado: true, enviado: r.enviado, motorizado: m.nombre, telefonoMotorizado: m.telefono, ...(r.sinCambios ? { sinCambios: true } : {}), ...extra })
      .catch(() => undefined);
    return r;
  };

  if (FINALES.has(e.estado)) return anotar({ enviado: false, motivo: `el pedido ya está ${e.estado}.` });
  if (!e.phone) return anotar({ enviado: false, motivo: 'el pedido no tiene teléfono.' });
  if (nueve(e.phone) === nueve(m.telefono)) return anotar({ enviado: false, motivo: 'el número del motorizado es el mismo del cliente: revisa los datos que mandó GSG.' });
  // Flujo acordado (paso 11): el aviso sale para un pedido con la ubicación ya
  // registrada. Si el cliente aún no la mandó, no se le escribe; el motorizado
  // queda guardado y un EN_DESPACHO posterior de GSG le vuelve a avisar.
  // Un cliente que pidió «cambio de ubicación» vuelve a «pendiente» pero ya
  // tenía una registrada (queda en ubicacionAnterior): a ese sí se le avisa.
  if (e.ubicacionEstado === 'pendiente' && e.ubicacionAnteriorLat == null) {
    return anotar({ enviado: false, motivo: 'el cliente todavía no registró su ubicación: el aviso del motorizado sale cuando ya la registró.' });
  }

  const eventos = await deps.repos.entregas.eventos(e.id, 500).catch(() => []);
  const enviadosTodos = eventos.filter((ev) => ev.payload?.avisoMotorizado === true && ev.payload?.enviado === true);
  // Si despacho anulo la salida (SALIDA_ANULADA), lo de antes ya no cuenta: la
  // nueva salida se avisa aunque sea el mismo motorizado. El tope total evita
  // que un ir y venir de salidas le llene el chat al cliente.
  const ultimaAnulacion = Math.max(0, ...eventos.filter((ev) => ev.payload?.salidaAnulada === true).map((ev) => ev.id));
  const previos = enviadosTodos.filter((ev) => ev.id > ultimaAnulacion);
  if (enviadosTodos.length >= MAX_AVISOS_MOTORIZADO_TOTAL) {
    return anotar({ enviado: false, motivo: `ya se le mandaron ${MAX_AVISOS_MOTORIZADO_TOTAL} avisos de motorizado por este pedido contando las salidas anuladas (el máximo).` });
  }
  // El mismo motorizado otra vez (GSG reenvia el aviso): no se le escribe de nuevo.
  if (previos.some((ev) => nueve(String(ev.payload?.telefonoMotorizado ?? '')) === nueve(m.telefono))) {
    return { enviado: false, sinCambios: true, motivo: 'Ya se le avisó de este mismo motorizado: no se repite.' };
  }
  if (previos.length >= MAX_AVISOS_MOTORIZADO) {
    return anotar({ enviado: false, motivo: `ya se le mandaron ${MAX_AVISOS_MOTORIZADO} avisos de motorizado por este pedido (el máximo).` });
  }

  const ajustes = deps.ajustes();
  const contacto = await deps.repos.contacts.getByPhone(e.phone).catch(() => null);
  const ultima = contacto?.lastInboundAt ? new Date(contacto.lastInboundAt).getTime() : null;
  const enVentana = ultima != null && ahora().getTime() - ultima <= VENTANA_AVISO_MOTORIZADO_MS;
  const nombre = (e.nombre ?? '').trim().split(/\s+/)[0] || 'cliente';
  const pedido = e.datosEnvio?.tracking ?? e.referencia;

  try {
    let salida;
    let via: 'texto' | 'plantilla';
    let texto: string | undefined;
    if (enVentana) {
      via = 'texto';
      texto = textoAvisoMotorizado(e, m, ajustes, deps.negocio());
      salida = await deps.sender.send({ phone: e.phone, kind: 'freeform', category: 'UTILITY', text: texto, origen: 'sistema', respetarVentana: true, avisoGsg: true });
    } else {
      // Fuera de la ventana solo sale una plantilla aprobada por Meta.
      const plantilla = (await deps.repos.templates.list().catch(() => [])).find((t) => t.name === PLANTILLA_AVISO_MOTORIZADO && t.status === 'APPROVED');
      if (!plantilla) {
        return anotar({
          enviado: false,
          motivo: ultima
            ? `el cliente escribió por última vez hace más de 24 h y la plantilla «${PLANTILLA_AVISO_MOTORIZADO}» no está aprobada por Meta: fuera de la ventana no se le escribe.`
            : `el cliente todavía no ha escrito y la plantilla «${PLANTILLA_AVISO_MOTORIZADO}» no está aprobada por Meta: fuera de la ventana no se le escribe.`,
        });
      }
      via = 'plantilla';
      salida = await deps.sender.send({
        phone: e.phone, kind: 'template', category: plantilla.category, templateName: plantilla.name, templateLanguage: plantilla.language,
        variables: [nombre, pedido, m.nombre, telefonoEnPalabras(m.telefono)], origen: 'sistema', avisoGsg: true,
      });
    }
    if (salida.ok) return anotar({ enviado: true, motivo: 'Enviado.' }, { via, wamid: salida.wamid, ...(texto ? { texto } : {}) });
    const motivo = 'blocked' in salida && salida.blocked ? salida.reason : 'error' in salida ? salida.error : 'el envío falló';
    return anotar({ enviado: false, motivo: `no salió: ${motivo}.` }, { via });
  } catch (error) {
    return anotar({ enviado: false, motivo: `no salió: ${error instanceof Error ? error.message : String(error)}.` });
  }
}
