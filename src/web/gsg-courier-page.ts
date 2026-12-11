import { calcularVencimientoClave } from './vencimiento-clave.js';
import { appShell } from './shell.js';
import { escapeHtml } from './login-page.js';
import { MENSAJE_ERROR_HTTP_JS } from './bandeja-mensajes.js';
import { NOMBRES_PERMISOS, PERMISOS, PERMISOS_GSG } from '../auth/permisos.js';

/** Los permisos del paquete de GSG con la API que abre cada uno (ver las rutas de src/api/v1). */
const PARA_QUE_API: Record<(typeof PERMISOS_GSG)[number], string> = {
  'entregas:gestionar': 'API 1 y API 2',
  'entregas:leer': 'Consultar pedidos',
  'conversaciones:leer': 'API 3',
};
const PAQUETE_GSG = PERMISOS_GSG.map((p) => ({ permiso: p, api: PARA_QUE_API[p], texto: PERMISOS[p] }));

/** Los 12 campos del contrato con GSG Courier. */
export const EJEMPLO_COURIER = { pedidos: [{
  tracking: 'GSG-E-205', empresa: 'Tienda Uno', cliente: 'Ana Pérez', telefono: '987654321',
  metodoPago: 'Efectivo', montoCobrar: 85,
  distrito: 'Lince', direccion: 'Av. Lima 123', fecRuta: '2026-10-03', telefono2: '988777666',
  producto: 'Zapatos', cantBultos: 2,
}] };

/** [campo de Courier, nombre JSON, obligatorio, detalle] */
export const CAMPOS: Array<[string, string, boolean, string]> = [
  ['Código de tracking', 'tracking', true, 'El que manda GSG; identifica el pedido (no se duplica en el día).'],
  ['Empresa', 'empresa', true, 'Nombre o {codigo, nombre}.'],
  ['Cliente', 'cliente', true, 'Nombre del cliente.'],
  ['Teléfono', 'telefono', true, 'WhatsApp del cliente.'],
  ['Método de pago', 'metodoPago', true, ''],
  ['Monto Cobrar', 'montoCobrar', true, 'Número (por ejemplo 45.50); 0 si ya está pagado.'],
  ['Distrito', 'distrito', false, ''],
  ['Dirección', 'direccion', false, ''],
  ['Fec Ruta', 'fecRuta', false, 'Dato del pedido; no programa mensajes.'],
  ['Teléfono 2', 'telefono2', false, ''],
  ['Producto', 'producto', false, ''],
  ['Cant Bultos', 'cantBultos', false, 'Entero no negativo.'],
  ['Motorizado', 'motorizado', false, '{nombre, telefono}. Con su teléfono, ese motorizado puede escribir «proceder cambio de ubicación» a este WhatsApp y se registra la última ubicación que mandó el cliente. No se le escribe nada por venir aquí.'],
];

/** Los campos de antes: se siguen aceptando para no romper envíos anteriores, pero no son parte del contrato. */
const CAMPOS_ANTERIORES = ['driver', 'costServ', 'referenciaDireccion', 'fecRegistro', 'observacionCliente', 'detalleProducto', 'tamano', 'clientePagaDelivery', 'sede', 'tipoRuta', 'nroDocumento', 'agenciaNombre', 'agenciaDestino', 'pagoEnDestino'];

/** Un cuerpo de ejemplo de la API 2 (el mismo tracking que el ejemplo de la API 1). */
export const EJEMPLO_FLUJO = { tracking: 'GSG-E-205', accion: 'CANCELAR', motivo: 'El cliente anuló el pedido' };

/** API 2: los campos de una orden de cancelar o reintentar. [nombre JSON, obligatorio, detalle] */
export const CAMPOS_FLUJO: Array<[string, boolean, string]> = [
  ['tracking', true, 'El tracking del pedido en curso (texto o número).'],
  ['accion', true, '"CANCELAR": el bot deja de escribirle por ese tracking. "REINTENTAR": se le vuelve a escribir.'],
  ['telefono', false, 'Solo con REINTENTAR: el teléfono corregido; se le escribe al número nuevo.'],
  ['motivo', false, 'Texto corto para la actividad del pedido (hasta 300 caracteres).'],
  ['simular', false, 'true: dice lo que haría sin cambiar nada.'],
];

/**
 * API 2: lo que contesta una orden, y como sacar cada respuesta en Postman
 * (con `codigo` entre comillas invertidas se pinta como codigo).
 */
const RESPUESTAS_FLUJO: Array<[string, string, string]> = [
  ['200', 'Hecho: «detalle» dice qué pasó. Con «simulado: true», es lo que haría.', 'Crea el pedido con la API 1 y luego `POST /api/v1/flujo` con `{ "tracking": "GSG-E-205", "accion": "CANCELAR", "simular": true }`.'],
  ['200 (sinCambios)', 'Ya estaba así: una repetición no le escribe dos veces al cliente.', 'Manda dos veces seguidas `{ "tracking": "GSG-E-205", "accion": "CANCELAR" }` (sin simular): la segunda trae `"sinCambios": true`.'],
  ['400', 'Falta el tracking, la acción no es CANCELAR o REINTENTAR, o el teléfono corregido no vale: «detalles» dice qué campo.', '`{ "tracking": "GSG-E-205", "accion": "BORRAR" }`, o `{ "accion": "CANCELAR" }` (sin tracking), o `"telefono": "12"` con REINTENTAR.'],
  ['401', 'Sin clave, o la clave no existe o fue revocada.', 'Quita la cabecera `X-API-Key`, o pon una clave inventada.'],
  ['403', 'La clave es válida pero no tiene permiso de recepción.', 'Usa una clave creada solo para leer (sin `entregas:gestionar`).'],
  ['404', 'No hay ningún pedido en curso con ese tracking (los de días anteriores se cierran con el día: mándalo como pedido nuevo).', '`{ "tracking": "NO-EXISTE-1", "accion": "CANCELAR" }`.'],
  ['405', 'Se usó GET u otro método: la API 2 solo acepta POST.', 'Cambia el método a `GET` en `/api/v1/flujo`.'],
  ['409', 'Ya está entregado, cancelado o terminado, o espera «Confirmar y enviar».', 'Cancela el pedido (`"accion": "CANCELAR"`, sin simular) y después manda `"accion": "REINTENTAR"` con el mismo tracking.'],
  ['429', 'Más de 120 llamadas por minuto con la misma clave (se cuentan junto con la API 1).', 'Con el Runner de Postman, repite la llamada 125 veces en menos de un minuto.'],
];

/** API 3 (GET): los parametros de GET /api/v1/historial. [nombre, obligatorio, detalle] */
export const CAMPOS_CHAT: Array<[string, string, string]> = [
  ['tracking', 'Sí', 'El tracking del pedido, el mismo que GSG mandó en la API 1. El WhatsApp del chat sale del pedido: no se manda.'],
  ['limite', 'No', 'Cuántos mensajes devolver (1 a 200; 60 por defecto).'],
  ['antesDe', 'No', 'El «cursor» del mensaje más antiguo ya recibido, para pedir los anteriores.'],
];

/** API 3 (GET): un ejemplo de la dirección. */
export const EJEMPLO_CHAT = 'GET /api/v1/historial?tracking=GSG-E-205';

/** API 3 (GET): un ejemplo de la respuesta. */
export const EJEMPLO_RESPUESTA_CHAT = {
  tracking: ['GSG-E-205'],
  contacto: { id: '8c7dbdc1-6bb9-462b-b379-1cddbf830002', telefono: '51987654321', nombre: 'Ana Perez' },
  mensajes: [
    { id: 'wamid.HBgL...', cursor: 12, direccion: 'entrante', tipo: 'text', texto: 'Hola, ya estoy en casa', transcripcion: null, anuncio: null, datos: null, fecha: '2026-10-24T15:29:10.000Z', autor: null, autorNombre: null, emisor: null, voz: false, estado: 'delivered' },
  ],
  hayMas: false,
};

/** API 3 (GET): lo que contesta GET /api/v1/historial, y como sacar cada respuesta en Postman. */
const RESPUESTAS_CHAT: Array<[string, string, string]> = [
  ['200', 'El chat del WhatsApp de ese tracking: «tracking» (lista), «contacto», «mensajes» y «hayMas».', '`GET /api/v1/historial?tracking=GSG-E-205`, con el pedido creado antes con la API 1 y un cliente que ya tenga mensajes.'],
  ['400', 'Falta el tracking, o «limite» no vale (fuera de 1 a 200).', '`GET /api/v1/historial` sin parámetros, o `?tracking=GSG-E-205&limite=500`.'],
  ['401', 'Sin clave, o la clave no existe o fue revocada.', 'Quita la cabecera `X-API-Key`, o pon una clave inventada.'],
  ['403', 'La clave no tiene el permiso de leer conversaciones (conversaciones:leer).', 'Usa una clave creada solo con `entregas:gestionar`.'],
  ['404', 'No hay ningún pedido con ese tracking, o ese pedido todavía no tiene chat.', '`?tracking=NO-EXISTE-1`.'],
  ['429', 'Más de 120 intentos con claves que no valen, en un minuto, desde la misma dirección: esperar lo que dice Retry-After. (Con claves buenas no hay límite por minuto en esta API.)', 'Con el Runner de Postman, repite la llamada 125 veces con una clave inventada en menos de un minuto.'],
];

/** API 4 (POST): los campos del cuerpo de POST /api/v1/chat. [nombre, obligatorio, detalle] */
export const CAMPOS_MENSAJE: Array<[string, string, string]> = [
  ['tracking', 'Sí', 'El tracking del pedido, el mismo que GSG mandó en la API 1. El mensaje sale al WhatsApp de ese pedido: el teléfono no se manda.'],
  ['texto', 'Sí, si no va «media»', 'Lo que se le escribe al cliente (hasta 4000 caracteres). Con «media» es el pie de la foto, el video o el documento; un audio no lleva texto.'],
  ['media.url', 'Sí, si no va «texto»', 'Dirección http o https de una foto, un video o un audio. GSGchat baja el fichero (hasta 16 MB), comprueba que es lo que dice ser y lo manda por WhatsApp. Fotos: jpeg, png o webp. Videos: mp4 o 3gp. Audios: ogg, mp3, m4a, aac o amr.'],
  ['media.base64', 'Alternativa a media.url', 'El fichero mismo en base64 dentro del JSON (con o sin el prefijo data:image/jpeg;base64,), para quien no tiene una dirección pública. Hasta 16 MB ya decodificado. Va media.url o media.base64, no los dos.'],
  ['media.tipo', 'No', 'imagen, video, audio o documento. Sin él se deduce del fichero.'],
  ['media.voz', 'No', 'true para que el audio salga como nota de voz.'],
  ['idExterno', 'Sí', 'El id que GSG le puso a este mensaje. Evita duplicados: si GSG reintenta el mismo mensaje, no se manda otra vez al cliente.'],
  ['usuario.id', 'Sí', 'El id del usuario de GSG que escribe (texto o número).'],
  ['usuario.nombre', 'No', 'Su nombre, que se ve en el chat (por ejemplo el del motorizado).'],
  ['usuario.rol', 'No', 'Su rol en GSG al momento de escribir (por ejemplo motorizado u operador).'],
];

/** API 4 (POST): un ejemplo del cuerpo. */
export const EJEMPLO_MENSAJE = { tracking: 'GSG-E-205', texto: 'Hola, soy tu motorizado, llego en 10 minutos', idExterno: 'gsg-msg-998', usuario: { id: 77, nombre: 'Juan', rol: 'motorizado' } };

/** API 4 (POST): lo que contesta POST /api/v1/chat. */
const RESPUESTAS_MENSAJE: Array<[string, string, string]> = [
  ['200', 'Salió por WhatsApp («estado: enviado», con el id del mensaje). Si el mismo «idExterno» ya había salido: «duplicado: true» y no se escribe otra vez al cliente.', '`POST /api/v1/chat` con el JSON de ejemplo y una clave con `mensajes:enviar`. Repite la misma llamada: la segunda trae `"duplicado": true`.'],
  ['200 («estado: comando»)', 'El texto era «proceder cambio de ubicación»: NO se le manda al cliente. GSGchat toma la última ubicación que el cliente mandó por WhatsApp y la registra en sus pedidos (aunque haya pasado la hora límite). «comando.resultado» dice qué pasó: «cambiada» (y «comando.mapa» con la nueva), «sin_ubicacion» (el cliente no mandó ninguna), «sin_cambio» (ya era la registrada) o «sin_pedidos». «comando.mensaje» lo explica en palabras.', '`{ "tracking": "GSG-E-205", "texto": "proceder cambio de ubicación", "idExterno": "gsg-msg-999", "usuario": { "id": 77, "nombre": "Juan", "rol": "motorizado" } }` con un cliente que mandó otro pin después de la hora límite.'],
  ['202', 'No salió porque una guarda lo frenó (por ejemplo, la ventana de 24 h de WhatsApp está cerrada o el cliente se dio de baja): «motivo» dice cuál. Ese «idExterno» no se apunta: se puede reintentar.', 'Escríbele a un cliente que no ha escrito en las últimas 24 h con el proveedor oficial de Meta.'],
  ['400', 'Falta el tracking, el texto, el «idExterno» o el «usuario.id», o el texto está vacío.', '`{ "tracking": "GSG-E-205", "texto": "Hola" }` (sin idExterno ni usuario).'],
  ['401', 'Sin clave, o la clave no existe o fue revocada.', 'Quita la cabecera `X-API-Key`.'],
  ['403', 'La clave no tiene el permiso de mandar mensajes (mensajes:enviar).', 'Usa una clave creada antes de este cambio o solo con `conversaciones:leer`.'],
  ['404', 'No hay ningún pedido con ese tracking.', '`{ "tracking": "NO-EXISTE-1", ... }`.'],
  ['409', 'El «idExterno» ya se usó con otro tracking, o ese mismo mensaje se está enviando ahora mismo.', 'Manda el mismo `idExterno` con un tracking distinto.'],
  ['502', 'WhatsApp rechazó el envío: «error» dice por qué. Ese «idExterno» no se apunta.', 'No se provoca desde Postman: depende de WhatsApp.'],
];

/** API 1: lo que contesta POST /api/v1/entregas, y como sacar cada respuesta en Postman. */
const RESPUESTAS: Array<[string, string, string]> = [
  ['201', 'Al menos un pedido quedó guardado. Cada uno trae su id real (el de GSGchat) y el estado de su primer mensaje.', '`POST /api/v1/entregas` con el JSON de ejemplo y un `tracking` nuevo (por ejemplo `GSG-E-205`).'],
  ['200', 'Todos ya estaban (repetidos): no se duplicó nada; vienen en «existentes» con su id.', 'Manda otra vez exactamente el mismo pedido, el mismo día.'],
  ['400', 'Datos faltantes o con formato incorrecto: «detalles» dice qué campo de qué pedido. No se guarda ninguno.', 'Quita `"telefono"` del pedido, pon `"telefono": "12"`, manda `{ "pedidos": [] }` o un JSON roto (sin cerrar una llave).'],
  ['400 (accion)', 'Se mandó una orden de la API 2 a la dirección de pedidos.', '`POST /api/v1/entregas` con `{ "tracking": "GSG-E-205", "accion": "CANCELAR" }`: dice que va en `/api/v1/flujo`.'],
  ['401', 'Sin clave, o la clave no es válida o fue revocada.', 'Quita la cabecera `X-API-Key`, pon una clave inventada, o usa una clave revocada.'],
  ['403', 'La clave es válida pero no tiene permiso de recepción (entregas:gestionar), o la tienda está suspendida.', 'Usa una clave creada solo para leer (sin `entregas:gestionar`).'],
  ['404', 'La ruta no existe (por ejemplo, con /tienda/<nombre> delante).', '`POST /tienda/<nombre>/api/v1/entregas` (la recepción no lleva nombre de tienda: la clave la decide).'],
  ['405', 'Método no permitido: los pedidos se mandan con POST (la cabecera Allow dice cuáles valen).', 'Cambia el método a `PUT` o `DELETE` en `/api/v1/entregas`.'],
  ['409', 'La clave está registrada en dos tiendas: no se sabe a cuál va.', 'No se provoca a propósito: solo pasa si la misma clave quedó en dos tiendas.'],
  ['413', 'El cuerpo pasa de 4 MiB: dividir los pedidos en varias llamadas (hasta 600 por llamada).', 'Manda un pedido con un campo de relleno de más de 4 MiB (más de 4 millones de letras).'],
  ['415', 'No es JSON: mandar Content-Type: application/json.', 'Cambia el Body a `Text` (o la cabecera `Content-Type: text/plain`).'],
  ['429', 'Más de 120 llamadas por minuto con la misma clave: esperar lo que dice Retry-After.', 'Con el Runner de Postman, repite la llamada 125 veces en menos de un minuto.'],
  ['503', 'La base de datos no responde: repetir la misma llamada (lo ya guardado no se duplica).', 'No se provoca desde Postman: solo pasa si la base de datos está caída.'],
  ['500', 'Error interno inesperado: repetir la misma llamada; queda en el registro del servidor.', 'No se provoca desde Postman: es un fallo del servidor.'],
];

export function gsgCourierPage(opts: { nombreNegocio: string; disponible: boolean; demo?: boolean }): string {
  const ejemplo = JSON.stringify(EJEMPLO_COURIER, null, 2);
  return appShell({ titulo: 'Nuestra API', subtitulo: 'El endpoint de GSGchat para GSG: dirección, claves, validación y recepciones',
    nombreNegocio: opts.nombreNegocio, demo: opts.demo,
    css: `.courier-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.courier-card{padding:24px;border:1px solid var(--borde);border-radius:var(--radio);background:var(--superficie);box-shadow:var(--sombra);min-width:0}.courier-card>label{display:block;margin:14px 0 6px}.courier-card h2{margin-top:0}.courier-card input,.courier-card textarea{width:100%;box-sizing:border-box}.courier-card textarea{min-height:300px;padding:14px;font:13px/1.6 var(--mono)}.clave-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:18px}.clave-field label{display:block;margin-bottom:8px;font-weight:600}.clave-field select,.clave-field input{width:100%}.clave-permisos{margin:20px 0;padding:18px;border:1px solid var(--borde);border-radius:12px}.clave-permisos-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}.clave-permiso{display:flex;align-items:flex-start;gap:10px;padding:12px;background:var(--superficie-2);border-radius:8px;font-size:13px}.courier-card .clave-permiso input{width:auto;flex-shrink:0;margin-top:3px;accent-color:var(--primario)}.clave-secret-panel{background:var(--superficie-2);padding:20px;border:1px solid var(--borde);border-radius:12px;margin-bottom:18px}.courier-secret{display:block;padding:12px;background:var(--superficie);border-radius:8px}.courier-wide{grid-column:1/-1}.courier-actions{display:flex;gap:10px;flex-wrap:wrap;margin:14px 0}.courier-scroll{overflow-x:auto;border:1px solid var(--borde);border-radius:var(--radio-sm);margin:10px 0}.courier-scroll:empty{display:none}.courier-scroll:has(>p:only-child){border:0}.courier-card .na-apis{border:1px solid var(--borde);border-radius:var(--radio-sm);border-collapse:separate;border-spacing:0;overflow:hidden}.courier-card pre{white-space:pre-wrap;overflow-wrap:anywhere}.courier-secret{overflow-wrap:anywhere}.courier-card small{display:block;margin-top:8px}.api-num{display:inline-block;margin-right:8px;padding:2px 9px;border-radius:999px;background:var(--primario-suave);color:var(--primario);font-size:.78em;font-weight:700;vertical-align:middle;white-space:nowrap}.postman{margin:12px 0;padding:14px;border:1px dashed var(--borde);border-radius:12px}.postman h3{margin-top:0}.postman ol{margin:6px 0 8px;padding-left:20px}.postman li{margin:4px 0}.postman-url{overflow-wrap:anywhere}.api-json{padding:12px;border-radius:10px;background:var(--superficie-2);font:13px/1.5 monospace}.courier-status{padding:11px 14px;border-radius:var(--radio-sm);background:var(--superficie-2);border:1px solid var(--borde);margin:14px 0;font-size:13.5px}#np-flujo-form{display:grid;gap:6px}.np-check{display:flex;gap:8px;align-items:center}.courier-card .np-check input{width:auto}#np-flujo-resultado{white-space:pre-wrap;overflow-wrap:anywhere;max-height:320px;overflow:auto}@media(max-width:800px){.courier-grid,.clave-form-grid,.clave-permisos-grid{grid-template-columns:1fr}}@media(max-width:640px){.courier-card{padding:16px}.courier-card .na-apis{display:block;overflow-x:auto}.courier-card .na-apis td:last-child{min-width:170px}.courier-card .na-apis code{white-space:nowrap}}
.na-pestanas .api-num{margin-right:0;font-size:12px}
.na-pestanas{flex-wrap:wrap;overflow:visible;row-gap:2px}
.na-pestanas a{padding:9px 12px 11px}
.meta-aviso{margin:2px 0 10px;padding:9px 12px;border-radius:var(--radio-sm);font-size:13.5px;font-weight:600;border:1px solid var(--borde);background:var(--superficie-2)}
.meta-aviso.ok{color:var(--primario);border-color:color-mix(in srgb,var(--primario) 40%,transparent);background:var(--primario-suave)}
.meta-aviso.mal{color:#b42318;border-color:#f3b7b0;background:#fef3f2}
@media(prefers-color-scheme:dark){:root:not([data-theme="light"]) .meta-aviso.mal{color:#fda29b;border-color:#7a271a;background:transparent}}
:root[data-theme="dark"] .meta-aviso.mal{color:#fda29b;border-color:#7a271a;background:transparent}
.meta-secret-estado{margin:6px 0 0;font-size:13.5px;color:var(--texto-suave)}
.meta-secret-estado.guardada{color:var(--primario);font-weight:600}
.courier-grid{grid-template-columns:minmax(0,1fr);max-width:1100px}
.courier-grid>[data-na][hidden]{display:none}
.na-apis{margin:14px 0}.na-apis code{overflow-wrap:anywhere}
.na-clave{margin:6px 0 14px}
.courier-card h2{font-size:18px;margin-bottom:10px}.courier-cab{display:flex;gap:16px;align-items:flex-start;justify-content:space-between;margin-bottom:14px}.courier-cab h2{margin-bottom:4px}.courier-cab p{margin:0}.courier-api{display:inline-block;font-size:11.5px;font-weight:700;padding:1px 7px;border-radius:999px;background:var(--primario-suave);color:var(--primario);margin-right:4px}@media(max-width:640px){.courier-cab{flex-direction:column}}.courier-card>h3{margin-top:22px}.courier-card>small{color:var(--texto-suave)}
.av-hook{border:1px solid var(--borde);border-radius:12px;padding:16px;margin:12px 0}.av-hook h3{margin:0 0 4px;font-size:15px;overflow-wrap:anywhere}.av-hook .av-meta{margin:0 0 10px;font-size:13px;color:var(--texto-suave);overflow-wrap:anywhere}.av-eventos{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}.av-ev{display:flex;align-items:flex-start;gap:10px;padding:10px 12px;background:var(--superficie-2);border-radius:8px;font-size:13px;line-height:1.4}.courier-card .av-ev input{width:auto;flex-shrink:0;margin-top:3px;accent-color:var(--primario)}.av-ev code{font-weight:700}.av-ev.destacado{outline:2px solid var(--primario);outline-offset:-2px}.av-todos{margin:0 0 10px}.av-falta{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:999px;background:#fef3c7;color:#92400e;font-size:11.5px;font-weight:700}.av-ok{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:999px;background:var(--primario-suave);color:var(--primario);font-size:11.5px;font-weight:700}@media(max-width:800px){.av-eventos{grid-template-columns:1fr}}
.rw-fila{display:flex;gap:10px}.rw-fila input{flex:1}.rw-nota{margin:8px 0 0;font-size:13px}.rw-prueba{display:grid;grid-template-columns:2fr 1fr;gap:12px}.rw-prueba label{display:block;margin-bottom:6px;font-weight:600;font-size:13px}.rw-prueba input,.rw-prueba select{width:100%}.rw-chip{display:inline-block;padding:1px 8px;border-radius:999px;font-size:11.5px;font-weight:700;background:var(--superficie-2)}.rw-chip.cerrada,.rw-chip.error{background:#fee2e2;color:#991b1b}.rw-chip.abierta,.rw-chip.aplicado{background:var(--primario-suave);color:var(--primario)}.rw-chip.sin_pedidos,.rw-chip.ignorado_viejo,.rw-chip.recibido{background:#fef3c7;color:#92400e}@media(max-width:800px){.rw-prueba{grid-template-columns:1fr}.rw-fila{flex-direction:column}}`,
    contenido: `<nav class="na-pestanas s-pestanas" aria-label="Nuestra API">
      <a href="#t-resumen" data-na="resumen">Resumen</a>
      <a href="#t-api1" data-na="api1"><span class="api-num">API 1</span>Pedidos</a>
      <a href="#t-api2" data-na="api2"><span class="api-num">API 2</span>Cancelar o reintentar</a>
      <a href="#t-api3" data-na="api3"><span class="api-num">API 3</span>Historial del chat</a>
      <a href="#t-api4" data-na="api4"><span class="api-num">API 4</span>Recibir mensajes</a>
      <a href="#t-claves" data-na="claves">Claves</a>
      <a href="#t-validar" data-na="validar">Probar y validar</a>
      <a href="#t-llamadas" data-na="llamadas">Últimas llamadas</a>
      <a href="#t-meta" data-na="meta">Webhook de Meta</a>
      <a href="#t-avisos" data-na="avisos">Avisos a GSG</a>
      <a href="#t-rutas" data-na="rutas">Webhook de rutas</a>
    </nav>
    <div class="courier-grid">
      <section class="courier-card courier-wide" data-na="resumen"><h2>GSG llama → GSGchat recibe → el sistema procesa</h2>
        <p>Estas son <b>nuestras cuatro APIs</b>, las que GSG llama: la <b>API 1</b> para mandarnos los pedidos, la <b>API 2</b> para pedirnos cancelar o reintentar uno, la <b>API 3</b> para pedirnos el historial del chat de un tracking y la <b>API 4</b> para mandarnos un mensaje que escribe un usuario de GSG. Cada una tiene su dirección; todas usan la misma clave. Lo que GSGchat le manda o le pregunta a GSG está en <a href="/conexion-gsg">Conexión con GSG</a>.</p>
        ${opts.disponible ? '<p id="courier-estado" class="courier-status" role="status">Consultando claves y últimas recepciones…</p>' : '<p class="courier-status">El módulo de entregas no está disponible en este servidor.</p>'}
        <table class="na-apis"><thead><tr><th>API</th><th>Método</th><th>Dirección</th><th>Para qué</th></tr></thead><tbody>
          <tr><td><a href="#t-api1"><span class="api-num">API 1</span></a></td><td><span class="chip tono-azul sin-punto">POST</span></td><td><code>/api/v1/entregas</code></td><td>GSG nos manda los pedidos del día</td></tr>
          <tr><td><a href="#t-api2"><span class="api-num">API 2</span></a></td><td><span class="chip tono-azul sin-punto">POST</span></td><td><code>/api/v1/flujo</code></td><td>GSG nos pide cancelar o reintentar un pedido</td></tr>
          <tr><td><a href="#t-api3"><span class="api-num">API 3</span></a></td><td><span class="chip tono-verde sin-punto">GET</span></td><td><code>/api/v1/historial?tracking=…</code></td><td>GSG pide el historial del chat de un tracking y GSGchat responde con sus mensajes</td></tr>
          <tr><td><a href="#t-api4"><span class="api-num">API 4</span></a></td><td><span class="chip tono-azul sin-punto">POST</span></td><td><code>/api/v1/chat</code></td><td>GSG nos manda un mensaje que escribe uno de sus usuarios y GSGchat lo envía al cliente</td></tr>
        </tbody></table>
        <p class="na-clave">Las cuatro usan la misma clave en la cabecera <code>X-API-Key</code>. Se crea en <a href="#t-claves">Claves</a>. <a class="btn sm" href="/soporte#pruebas-api-gsg">Ver instrucciones de pruebas</a></p>
        <a href="/hoy">Ver pedidos recibidos</a> · <a href="/conexion-gsg">Conexión con GSG (lo que le enviamos)</a>
        <small>Con «Confirmar la lista de GSG» activado, los pedidos esperan aprobación en Números del día. Desactivado, el motor los procesa automáticamente.</small>
      </section>
      <section class="courier-card" id="api-1" data-na="api1"><h2><span class="api-num">API 1</span> Recibir pedidos</h2>
        <p>GSG nos manda los pedidos del día. Entrega esta dirección al programador de GSG Courier.</p>
        <label for="courier-url">Enviar pedidos con POST</label><input id="courier-url" readonly>
        <div class="courier-actions"><button class="btn" id="courier-copiar-url">Copiar dirección</button><button class="btn" id="courier-descargar">Descargar JSON de ejemplo</button></div>
        <p>Cuerpo: un pedido, una lista o <code>{ pedidos: [...] }</code>, hasta 600 por llamada. Un pedido repetido el mismo día no se duplica. <a href="#courier-campos">Campos</a> · <a href="#courier-respuestas">respuestas</a> · <a class="ver-manual" href="/soporte#pruebas-api-gsg">Ver instrucciones de pruebas</a></p>
        <a href="/api/v1/openapi.json" target="_blank" rel="noopener">Ver el OpenAPI</a> · <a href="/api/v1/openapi.json" download="contrato-gsgchat.json">Descargar el OpenAPI</a>
      </section>
      <section class="courier-card" id="api-2" data-na="api2"><h2><span class="api-num">API 2</span> Cancelar o reintentar un pedido</h2>
        <p>GSG nos pide dejar de escribirle a un tracking, o volver a escribirle porque ya corrigió los datos.</p>
        <label for="courier-url-2">Enviar con POST</label><input id="courier-url-2" readonly>
        <div class="courier-actions"><button class="btn" id="courier-copiar-url-2" type="button">Copiar dirección</button></div>
        <p>Misma clave que la API 1. <a class="ver-manual" href="/soporte#pruebas-api-gsg">Ver instrucciones de pruebas</a></p>
        <p>Para reintentar con el teléfono corregido: <code>{ "tracking": "GSG-E-205", "accion": "REINTENTAR", "telefono": "987654321" }</code></p>
        <div class="courier-scroll"><table><thead><tr><th>Campo</th><th>Obligatorio</th><th>Detalle</th></tr></thead><tbody>${CAMPOS_FLUJO.map(([json, obligatorio, detalle]) => `<tr><td><code>${escapeHtml(json)}</code></td><td>${obligatorio ? 'Sí' : 'No'}</td><td>${escapeHtml(detalle)}</td></tr>`).join('')}</tbody></table></div>
        <h3 id="respuestas-2">Respuestas</h3>
        <div class="courier-scroll"><table><thead><tr><th>HTTP</th><th>Significado</th></tr></thead><tbody>${RESPUESTAS_FLUJO.map(([c, t]) => `<tr><td><b>${escapeHtml(c)}</b></td><td>${escapeHtml(t)}</td></tr>`).join('')}</tbody></table></div>
        <h3>Probar</h3>
        <p>La misma lógica que cuando GSG llama a la API 2. Por defecto se simula: dice lo que haría sin tocar el pedido.</p>
        <form id="np-flujo-form" novalidate>
          <label for="np-tracking">Tracking</label><input id="np-tracking" autocomplete="off" placeholder="GSG-E-205" required>
          <label for="np-accion">Acción</label><select id="np-accion"><option value="REINTENTAR">REINTENTAR</option><option value="CANCELAR">CANCELAR</option></select>
          <label for="np-telefono">Teléfono corregido (opcional, solo REINTENTAR)</label><input id="np-telefono" type="tel" autocomplete="off" placeholder="987654321">
          <label class="np-check"><input id="np-simular" type="checkbox" checked> Simular: decir lo que haría sin cambiar el pedido</label>
          <div class="courier-actions"><button class="btn primario" id="np-flujo-enviar" type="submit" ${opts.disponible ? '' : 'disabled'}>Enviar</button></div>
        </form>
        <pre id="np-flujo-resultado" role="status" aria-live="polite"></pre>
      </section>
      <section class="courier-card" id="api-3" data-na="api3"><h2><span class="api-num">API 3</span> Historial del chat de un pedido <span class="chip tono-verde sin-punto">GET</span></h2>
        <p>Cuando el motorizado abre el chat de un tracking en GSG, GSG hace un <b>GET</b> a esta dirección con <b>solo el tracking</b> y GSGchat le responde, en la misma llamada, con el historial del chat del WhatsApp de ese pedido. El teléfono no se manda: GSG ya lo dio en la <a href="#t-api1">API 1</a> y queda guardado en el pedido. Esta llamada solo devuelve el chat: no envía mensajes ni cambia el pedido. Para escribirle al cliente está la <a href="#t-api4">API 4</a>.</p>
        <label for="courier-url-3">Pedir el historial con GET</label><input id="courier-url-3" readonly>
        <div class="courier-actions"><button class="btn" id="courier-copiar-url-3" type="button">Copiar dirección</button></div>
        <p>Misma clave que las otras APIs, con el permiso <code>conversaciones:leer</code> (las claves nuevas ya lo traen). Ejemplo:</p>
        <pre class="api-json">${escapeHtml(EJEMPLO_CHAT)}</pre>
        <p>Si un cliente tiene varios trackings, todos muestran el mismo chat (el de su WhatsApp). El tracking no distingue mayúsculas.</p>
        <div class="courier-scroll"><table><thead><tr><th>Parámetro</th><th>Obligatorio</th><th>Detalle</th></tr></thead><tbody>${CAMPOS_CHAT.map(([json, obligatorio, detalle]) => `<tr><td><code>${escapeHtml(json)}</code></td><td>${escapeHtml(obligatorio)}</td><td>${escapeHtml(detalle)}</td></tr>`).join('')}</tbody></table></div>
        <h3>Lo que responde GSGchat</h3>
        <p><code>tracking</code> es una lista (el pedido por el que se preguntó va primero), <code>contacto</code> trae <code>id</code>, <code>telefono</code> y <code>nombre</code>, y cada mensaje trae <code>id</code> (el de WhatsApp), <code>tipo</code>, <code>texto</code>, <code>transcripcion</code>, <code>anuncio</code>, <code>datos</code> y <code>fecha</code>, más <code>direccion</code>, <code>autor</code>, <code>emisor</code> (si lo escribió un usuario de GSG con la API 4), <code>estado</code> y <code>cursor</code>. El <code>cursor</code> de cada mensaje es lo que se manda en <code>antesDe</code> para pedir los anteriores.</p>
        <pre class="api-json">${escapeHtml(JSON.stringify(EJEMPLO_RESPUESTA_CHAT, null, 2))}</pre>
        <h3 id="respuestas-3">Respuestas</h3>
        <div class="courier-scroll"><table><thead><tr><th>HTTP</th><th>Significado</th></tr></thead><tbody>${RESPUESTAS_CHAT.map(([c, t]) => `<tr><td><b>${escapeHtml(c)}</b></td><td>${escapeHtml(t)}</td></tr>`).join('')}</tbody></table></div>
        <a href="/api/v1/openapi.json" target="_blank" rel="noopener">Ver el OpenAPI</a>
      </section>
      <section class="courier-card" id="api-4" data-na="api4"><h2><span class="api-num">API 4</span> Recibir un mensaje de un usuario de GSG <span class="chip tono-azul sin-punto">POST</span></h2>
        <p class="aviso"><b>Con filtro (11/12):</b> GSG ya no le escribe al cliente por su cuenta. Con el <b>filtro de mensajes de GSG</b> encendido (viene así de fábrica; se cambia en Pedidos GSG → Ajustes), lo que GSG manda por esta API <b>no sale solo</b>: queda en <a href="/mensajes-gsg">Mensajes de GSG</a> y una persona de GSGchat lo revisa y se lo envía al cliente (o lo descarta). GSG recibe <b>202 <code>estado: "retenido"</code></b>. Basta la clave de GSG de siempre (con <code>entregas:gestionar</code>). El motorizado al dar salida llega por el <a href="/conexion-gsg">webhook de rutas</a> con <code>EN_DESPACHO</code> y ese aviso sí lo escribe GSGchat solo.</p>
        <p>Cuando un usuario de GSG (por ejemplo el motorizado) escribe en el chat de un tracking, GSG nos lo manda con un <b>POST</b>. GSGchat lo envía por WhatsApp al número de ese pedido, lo guarda en el chat firmado como una persona (con el usuario y el rol de GSG) y <b>el bot se calla</b> en ese chat hasta que alguien lo reactive con «Reactivar bot». Lo que escriba el equipo desde GSGchat sale por el mismo chat, así que se ve en los dos sistemas.</p>
        <label for="courier-url-4">Mandar el mensaje con POST</label><input id="courier-url-4" readonly>
        <div class="courier-actions"><button class="btn" id="courier-copiar-url-4" type="button">Copiar dirección</button></div>
        <p>Con el filtro encendido basta la clave de GSG (<code>entregas:gestionar</code>). Con el filtro apagado el mensaje sale directo y pide el permiso <code>mensajes:enviar</code>, que ya no va en el paquete de GSG: hay que dárselo a la clave a mano en Claves. Pasa por las mismas reglas de WhatsApp que el resto de GSGchat. Ejemplo de cuerpo:</p>
        <pre class="api-json">${escapeHtml(JSON.stringify(EJEMPLO_MENSAJE, null, 2))}</pre>
        <p><b>Sin duplicados:</b> el <code>idExterno</code> es el id que GSG le pone al mensaje. Si GSG no recibe la respuesta y reintenta con el mismo <code>idExterno</code>, GSGchat contesta 200 con <code>duplicado: true</code> y no vuelve a escribirle al cliente.</p>
        <div class="courier-scroll"><table><thead><tr><th>Campo</th><th>Obligatorio</th><th>Detalle</th></tr></thead><tbody>${CAMPOS_MENSAJE.map(([json, obligatorio, detalle]) => `<tr><td><code>${escapeHtml(json)}</code></td><td>${escapeHtml(obligatorio)}</td><td>${escapeHtml(detalle)}</td></tr>`).join('')}</tbody></table></div>
        <h3 id="respuestas-4">Respuestas</h3>
        <div class="courier-scroll"><table><thead><tr><th>HTTP</th><th>Significado</th></tr></thead><tbody>${RESPUESTAS_MENSAJE.map(([c, t]) => `<tr><td><b>${escapeHtml(c)}</b></td><td>${escapeHtml(t)}</td></tr>`).join('')}</tbody></table></div>
        <a href="/api/v1/openapi.json" target="_blank" rel="noopener">Ver el OpenAPI</a>
      </section>
      <section class="courier-card courier-wide" data-na="claves"><h2>Claves API de GSGchat (para las cuatro APIs)</h2>
        <p>Administra el acceso de cada integración: la misma clave sirve para las cuatro APIs. El sistema guarda únicamente la huella de la clave.</p>
        <form id="courier-form"><div class="clave-form-grid"><div class="clave-field"><label for="courier-nombre">¿Para quién es esta clave?</label><input id="courier-nombre" required minlength="2" maxlength="80" autocomplete="off" placeholder="Ejemplo: GSG principal"></div>
        <div class="clave-field"><label for="courier-vigencia">Vencimiento</label><select id="courier-vigencia"><option value="nunca">No se acaba nunca</option><option value="7">En 7 días</option><option value="30">En 30 días</option><option value="90">En 90 días</option><option value="365">En 1 año (365 días)</option><option value="fecha">Digitar una fecha</option></select></div>
        <div class="clave-field" id="courier-fecha-campo" hidden><label for="courier-vence">Fecha y hora de vencimiento</label><input id="courier-vence" type="text" maxlength="16" placeholder="DD/MM/AAAA HH:mm" autocomplete="off" aria-describedby="courier-fecha-ayuda"><small id="courier-fecha-ayuda">Puedes escribir solo la fecha; vencerá a las 23:59. Se usa la hora local de tu navegador.</small></div></div>
        <fieldset class="clave-permisos" id="courier-permisos"><legend>Qué puede hacer esta clave</legend>
          <p id="courier-permisos-total" class="muted" hidden>Esta clave tiene acceso total: ya puede todo y sus permisos no se cambian aquí.</p>
          <div class="clave-permisos-grid">${PAQUETE_GSG.map((p) => `<label class="clave-permiso"><input type="checkbox" name="courier-permiso" value="${escapeHtml(p.permiso)}" checked><span><b>${escapeHtml(p.api)}</b><br>${escapeHtml(p.texto)}</span></label>`).join('')}</div>
          <small>Al editar, los permisos cambian en la misma clave y valen al instante: GSG no tiene que cambiar nada.</small>
        </fieldset>

        <div class="courier-actions"><button class="btn primario" id="courier-crear" type="submit" ${opts.disponible ? '' : 'disabled'}>Crear clave</button><button class="btn" id="courier-cancelar" type="button" hidden>Cancelar edición</button></div></form>
        <div id="courier-nueva" hidden class="clave-secret-panel"><h3 id="courier-secreto-titulo"></h3><p><strong>Guarda esta clave en un lugar seguro porque luego no la volverás a ver.</strong></p><p>Solo se muestra ahora. Si la pierdes, renueva la clave: la anterior dejará de funcionar.</p><code id="courier-secreto" class="courier-secret"></code><div class="courier-actions"><button class="btn" id="courier-copiar-clave">Copiar clave</button><button class="btn" id="courier-ocultar">Ocultar clave (ya la copié)</button></div></div>
        <div id="courier-claves" class="courier-scroll"></div><p id="courier-aviso" role="status" aria-live="polite"></p>
      </section>
      <section class="courier-card courier-wide" data-na="validar"><h2>Validar el formato de pedidos (API 1)</h2>
        <p>Pega el JSON de Courier. Esta prueba revisa campos, teléfonos y duplicados dentro del lote; no guarda pedidos ni envía WhatsApp.</p>
        <label for="courier-json">Pedidos en JSON</label><textarea id="courier-json" spellcheck="false">${escapeHtml(ejemplo)}</textarea>
        <div class="courier-actions"><button class="btn primario" id="courier-validar" ${opts.disponible ? '' : 'disabled'}>Validar sin encolar</button><button class="btn" id="courier-ejemplo">Restaurar ejemplo</button></div>
        <pre id="courier-validacion" role="status" aria-live="polite"></pre>
      </section>
      <section class="courier-card courier-wide" id="validar-2" data-na="validar"><h2>Validar el formato de órdenes (API 2)</h2>
        <p>Pega el JSON que mandaría GSG a la API 2. Revisa los campos y busca el pedido por su tracking; dice lo que haría <b>sin cambiar nada</b> (se valida siempre en modo simulado).</p>
        <label for="courier-json-2">Orden en JSON</label><textarea id="courier-json-2" spellcheck="false">${escapeHtml(JSON.stringify(EJEMPLO_FLUJO, null, 2))}</textarea>
        <div class="courier-actions"><button class="btn primario" id="courier-validar-2" type="button" ${opts.disponible ? '' : 'disabled'}>Validar sin cambiar nada</button><button class="btn" id="courier-ejemplo-2" type="button">Restaurar ejemplo</button></div>
        <pre id="courier-validacion-2" role="status" aria-live="polite"></pre>
      </section>
      <section class="courier-card courier-wide" id="webhook-meta" data-na="meta">
        <div class="courier-cab"><div><h2>Webhook de WhatsApp Business API (Meta)</h2><p class="muted">Meta nos avisa aquí de cada mensaje que entra, de los estados de entrega, de las plantillas y de la calidad del número. Lo configura en el panel de Meta quien administra la app (GSG).</p></div><span id="meta-chip" class="chip tono-gris">Revisando…</span></div>
        <p id="meta-https" class="courier-status" hidden></p>
        <h3>1. Lo que se pega en Meta</h3>
        <p class="muted">developers.facebook.com → tu app → WhatsApp → Configuración → Webhook → Editar.</p>
        <label for="meta-url">URL de devolución de llamada</label>
        <input id="meta-url" readonly>
        <div class="courier-actions"><button class="btn" type="button" id="meta-copiar-url">Copiar URL</button></div>
        <p class="meta-aviso" id="meta-aviso-url" role="status" hidden></p>
        <label for="meta-token">Token de verificación (verify token)</label>
        <input id="meta-token" autocomplete="off" spellcheck="false" maxlength="200" placeholder="Pulsa «Generar uno» o escribe uno de al menos 8 caracteres">
        <div class="courier-actions"><button class="btn" type="button" id="meta-copiar-token">Copiar token</button><button class="btn" type="button" id="meta-generar">Generar uno</button><button class="btn primario" type="button" id="meta-guardar-token">Guardar token</button></div>
        <p class="meta-aviso" id="meta-aviso-token" role="status" hidden></p>
        <h3>2. Clave secreta de la app (App secret)</h3>
        <p class="muted">Con ella se comprueba que cada aviso viene de Meta y no de otro. Está en Configuración de la app → Básica → Clave secreta de la app. Se guarda cifrada y no se vuelve a mostrar.</p>
        <label for="meta-secret">App secret</label>
        <input id="meta-secret" type="password" autocomplete="off" spellcheck="false" maxlength="300">
        <p class="meta-secret-estado" id="meta-secret-estado"></p>
        <div class="courier-actions"><button class="btn primario" type="button" id="meta-guardar-secret">Guardar clave secreta</button><button class="btn peligro" type="button" id="meta-quitar-secret" hidden>Quitar</button></div>
        <p class="meta-aviso" id="meta-aviso-secret" role="status" hidden></p>
        <h3>3. Campos que hay que suscribir</h3>
        <div class="courier-scroll"><table><thead><tr><th>Campo</th><th>Para qué</th><th></th></tr></thead><tbody id="meta-campos"></tbody></table></div>
        <h3>4. Comprobar</h3>
        <p class="muted">Llama a este mismo webhook como lo haría Meta: el reto con el verify token y un aviso firmado con la clave secreta. No le escribe a nadie.</p>
        <div class="courier-actions"><button class="btn primario" type="button" id="meta-probar">Probar el webhook</button></div>
        <div id="meta-pasos"></div>
        <p class="courier-status" id="meta-estado" role="status"></p>
        <h3>Lo último que llegó</h3>
        <div id="meta-eventos" class="courier-scroll tablewrap"></div>
        <small>Mientras la app de Meta esté en modo desarrollo solo llegan los avisos de prueba del panel de Meta; los mensajes reales empiezan a llegar cuando la app pasa a modo Live.</small>
      </section>
      <section class="courier-card courier-wide" id="avisos-gsg" data-na="avisos">
        <div class="courier-cab"><div><h2>Avisos a GSG (webhooks)</h2><p class="muted">Lo que GSGchat le avisa a GSG al momento, sin que GSG tenga que preguntar. Marca qué avisos recibe cada dirección: el cambio vale al instante y GSG no tiene que cambiar nada.</p></div><button class="btn sm" type="button" id="avisos-refrescar">Actualizar</button></div>
        <div class="courier-status av-clave"><b>mensaje.estado</b> es el aviso del estado real de cada mensaje (le llegó o lo leyó; lo que WhatsApp rechaza no se le manda a GSG). Sin él, GSG solo ve el estado nuevo al recargar la conversación.</div>
        <div id="avisos-lista"></div>
        <p id="avisos-aviso" class="courier-status" role="status" aria-live="polite" hidden></p>
      </section>
      <section class="courier-card courier-wide" id="rutas-webhook" data-na="rutas">
        <div class="courier-cab"><div><h2>Webhook de estados de rutas</h2><p class="muted">El sistema de rutas de GSG avisa aquí cuando una ruta cambia de estado. El código de ruta es el <b>tracking del pedido</b>. GSG manda cuatro estados: con <b>INACTIVO</b> el chat de ese cliente se cierra: no sale ningún mensaje (ni automático ni escrito a mano) y no se gasta. <b>RECHAZADO, ENTREGADO y CANCELADO</b> no cierran el chat: sigue la regla de 24 horas. Si llega <b>cualquier otro estado</b> (por ejemplo EN RUTA, cuando un operador corrige una ruta), la ruta volvió a estar activa: si el chat estaba cerrado se abre solo y lo pendiente sigue.</p></div><button class="btn sm" type="button" id="rw-refrescar">Actualizar</button></div>
        <h3>1. Conexión</h3>
        <label for="rw-url">Dirección (POST)</label>
        <div class="rw-fila"><input id="rw-url" readonly><button class="btn" type="button" id="rw-copiar-url">Copiar</button></div>
        <p class="muted rw-nota">Header de seguridad: <code>x-webhook-secret: &lt;secreto&gt;</code> · Cuerpo JSON · Sin clave de API: la llave es el secreto.</p>
        <div id="rw-secreto-estado" class="courier-status">Leyendo…</div>
        <div class="courier-actions"><button class="btn primario" type="button" id="rw-generar">Generar secreto</button></div>
        <div id="rw-secreto-nuevo" class="clave-secret-panel" hidden><h3>Secreto nuevo</h3><p><strong>Cópialo ahora: no se vuelve a mostrar.</strong> Dáselo al sistema de rutas de GSG; el anterior ya no vale.</p><code id="rw-secreto" class="courier-secret"></code><div class="courier-actions"><button class="btn" type="button" id="rw-copiar-secreto">Copiar secreto</button><button class="btn" type="button" id="rw-ocultar">Ocultar (ya lo copié)</button></div></div>
        <h3>2. Qué manda GSG</h3>
        <pre class="api-json">{
  "ruta": "GSG123456",
  "estado": "INACTIVO",
  "fecha": "2026-11-12T15:30:00-05:00"
}</pre>
        <div class="courier-scroll"><table><thead><tr><th>Campo</th><th>Obligatorio</th><th>Qué es</th></tr></thead><tbody>
          <tr><td><code>ruta</code></td><td>Sí</td><td>El código de ruta: es el <b>tracking</b> del pedido, el mismo que GSG manda en la API 1 (por ejemplo <code>GSG123456</code>). Se cierra o abre el chat de ese pedido. También se acepta <code>idRuta</code>, <code>codigoRuta</code> o <code>rutaId</code>.</td></tr>
          <tr><td><code>estado</code></td><td>Sí</td><td>El estado nuevo: <b>INACTIVO</b> cierra el chat; <b>RECHAZADO</b>, <b>ENTREGADO</b> y <b>CANCELADO</b> no lo cierran (regla de 24 horas). Cualquier otro estado (EN RUTA…) quiere decir que la ruta volvió a estar activa y abre el chat si estaba cerrado. Da igual mayúsculas, tildes o «_».</td></tr>
          <tr><td><code>fecha</code></td><td>No (recomendado)</td><td>Cuándo cambió, en ISO 8601. Un aviso más viejo que el último aplicado a esa ruta se ignora: los avisos pueden llegar desordenados.</td></tr>
        </tbody></table></div>
        <small>Se acepta un aviso o una lista: <code>[ {…}, {…} ]</code> (hasta 200). En una lista, lo mal escrito vuelve aparte en <code>rechazados</code> y lo demás se procesa igual. Si despacho anula la salida, GSG manda <code>SALIDA_ANULADA</code>: se quita el motorizado y al cliente no se le escribe.</small>
        <div class="courier-scroll"><table><thead><tr><th>Respuesta</th><th>Significado</th></tr></thead><tbody>
          <tr><td><b>202</b></td><td>Recibido. Se contesta al momento y se procesa detrás; el resultado queda abajo, en «Lo último que llegó».</td></tr>
          <tr><td><b>400</b></td><td>El aviso no se entiende: <code>{ "ok": false, "codigo": "VALIDACION", "error": "…", "detalles": [{ "campo", "mensaje" }] }</code>.</td></tr>
          <tr><td><b>401</b></td><td>Falta el header <code>x-webhook-secret</code> o no es el vigente.</td></tr>
          <tr><td><b>503</b></td><td>Todavía no se generó el secreto (paso 1).</td></tr>
        </tbody></table></div>
        <h3>3. Probar</h3>
        <p class="muted">Simula un aviso de GSG. <b>Cierra o abre los chats de verdad</b> y queda en la bitácora marcado como prueba.</p>
        <div class="rw-prueba"><div><label for="rw-p-ruta">Código de ruta (tracking del pedido)</label><input id="rw-p-ruta" maxlength="120" placeholder="GSG123456"></div><div><label for="rw-p-estado">Estado</label><select id="rw-p-estado"><option>INACTIVO</option><option>RECHAZADO</option><option>ENTREGADO</option><option>CANCELADO</option><option>EN RUTA</option></select></div></div>
        <div class="courier-actions"><button class="btn primario" type="button" id="rw-probar">Probar aviso</button></div>
        <p id="rw-aviso" class="courier-status" role="status" aria-live="polite" hidden></p>
        <h3>4. Rutas y chats cerrados</h3>
        <div id="rw-rutas" class="courier-scroll tablewrap"></div>
        <h3>5. Lo último que llegó</h3>
        <div id="rw-eventos" class="courier-scroll tablewrap"></div>
      </section>
      <section class="courier-card courier-wide" data-na="llamadas"><div class="courier-cab"><div><h2>Últimas llamadas (API 1 y API 2)</h2><p class="muted">Lo que GSG nos envió: pedidos, órdenes de cancelar o reintentar, y las pruebas hechas desde esta pantalla.</p></div><button class="btn sm" id="courier-refrescar">Actualizar estado</button></div><div id="courier-bitacora" class="courier-scroll tablewrap"></div></section>
      <section class="courier-card courier-wide" id="courier-campos" data-na="api1"><h2>Campos que envía Courier (API 1)</h2><p>Obligatorios: tracking, empresa, cliente, telefono, metodoPago y montoCobrar. Si falta uno, la API responde 400 con el campo y el pedido. Los demás son opcionales; los textos admiten hasta 200 caracteres.</p><div class="courier-scroll"><table><thead><tr><th>Campo de Courier</th><th>Nombre JSON</th><th>Obligatorio</th><th>Detalle</th></tr></thead><tbody>${CAMPOS.map(([nombre, json, obligatorio, detalle]) => `<tr><td>${escapeHtml(nombre)}</td><td><code>${escapeHtml(json)}</code></td><td>${obligatorio ? 'Sí' : 'No'}</td><td>${escapeHtml(detalle)}</td></tr>`).join('')}</tbody></table></div><small>Campos anteriores que se siguen aceptando (fuera del contrato): ${CAMPOS_ANTERIORES.map((c) => escapeHtml(c)).join(', ')}.</small></section>
      <section class="courier-card courier-wide" id="courier-respuestas" data-na="api1"><h2>Respuestas de la recepción (API 1)</h2><p>Los errores vienen en JSON: <code>{ "ok": false, "codigo": "...", "error": "...", "detalles": [...] }</code>. Para probar respuestas concretas, sigue la guía de <a href="/soporte#pruebas-api-gsg">Soporte → Pruebas de Nuestra API</a>.</p><div class="courier-scroll"><table><thead><tr><th>HTTP</th><th>Significado</th></tr></thead><tbody>${RESPUESTAS.map(([c, t]) => `<tr><td><b>${escapeHtml(c)}</b></td><td>${escapeHtml(t)}</td></tr>`).join('')}</tbody></table></div></section>
    </div>`,
    script: String.raw`
(function () {
  var $ = function(id) { return document.getElementById(id); };
  var editando = null, editandoClave = null, ocupada = false;
  var PAQUETE = ${JSON.stringify(PAQUETE_GSG)};
  var EN_PAQUETE = PAQUETE.map(function(p) { return p.permiso; });
  var VALIDOS = ${JSON.stringify(NOMBRES_PERMISOS)};
  function casillas() { return Array.prototype.slice.call(document.querySelectorAll('[name="courier-permiso"]')); }
  function marcados() { return casillas().filter(function(x) { return x.checked; }).map(function(x) { return x.value; }); }
  function accesoTotal(c) { return (c.permisos || []).indexOf('*') >= 0; }
  function faltan(c) { return accesoTotal(c) ? [] : PAQUETE.filter(function(p) { return (c.permisos || []).indexOf(p.permiso) < 0; }); }
  function permisosDe(c) {
    if (accesoTotal(c)) return 'Acceso total';
    var lista = PAQUETE.filter(function(p) { return c.permisos.indexOf(p.permiso) >= 0; }).map(function(p) { return esc(p.api); });
    var otros = c.permisos.filter(function(p) { return EN_PAQUETE.indexOf(p) < 0; }).map(function(p) { return '<code>' + esc(p) + '</code>'; });
    return lista.concat(otros).join(' · ') || 'Ninguno';
  }
  function ponerCasillas(c) {
    var total = Boolean(c && accesoTotal(c));
    $('courier-permisos-total').hidden = !total;
    casillas().forEach(function(x) { x.checked = !c || total || c.permisos.indexOf(x.value) >= 0; x.disabled = total; });
  }
  var ejemplo = $('courier-json').value;
  var endpoint = location.origin + '/api/v1/entregas';
  $('courier-url').value = endpoint;
  var endpoint2 = location.origin + '/api/v1/flujo';
  $('courier-url-2').value = endpoint2;
  var endpoint3 = location.origin + '/api/v1/historial';
  $('courier-url-3').value = endpoint3 + '?tracking=GSG-E-205';
  var endpoint4 = location.origin + '/api/v1/chat';
  $('courier-url-4').value = endpoint4;
  function aviso(t) { $('courier-aviso').textContent = t; }
  function esc(t) { var el = document.createElement('span'); el.textContent = String(t == null ? '' : t); return el.innerHTML; }
${MENSAJE_ERROR_HTTP_JS}
  /* El error tal como lo dijo el servidor: «HTTP 400 · <su mensaje> · campo: detalle». */
  async function api(url, method, body) {
    var r;
    try {
      r = await fetch(url, { method: method || 'GET', credentials: 'same-origin', headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    } catch (fallo) { var sinRed = new Error('Sin conexión con el servidor'); sinRed.status = 0; throw sinRed; }
    var data = await r.json().catch(function () { return null; });
    if (!r.ok) {
      var e = new Error(mensajeDeErrorHttp(r.status, r.statusText, data));
      e.status = r.status; e.codigo = data && data.codigo; e.detalles = data && data.detalles; e.datos = data;
      throw e;
    }
    return data || {};
  }
  async function copiar(texto) {
    try { await navigator.clipboard.writeText(texto); aviso('Copiado.'); }
    catch(e) { aviso('Selecciona y copia el texto manualmente; el navegador no permitió copiar.'); }
  }
  $('courier-copiar-url').onclick = function() { copiar(endpoint); };
  $('courier-copiar-url-2').onclick = function() { copiar(endpoint2); };
  $('courier-copiar-url-3').onclick = function() { copiar(endpoint3 + '?tracking='); };
  $('courier-copiar-url-4').onclick = function() { copiar(endpoint4); };
  var ejemplo2 = $('courier-json-2').value;
  if ($('courier-descargar-2')) $('courier-descargar-2').onclick = function() {
    var url = URL.createObjectURL(new Blob([ejemplo2], {type:'application/json'}));
    var a = document.createElement('a'); a.href = url; a.download = 'orden-api2-ejemplo.json'; a.click(); URL.revokeObjectURL(url);
  };
  $('courier-ejemplo-2').onclick = function() { $('courier-json-2').value = ejemplo2; $('courier-validacion-2').textContent = ''; };
  $('courier-validar-2').onclick = async function() {
    var b = this; b.disabled = true;
    var cuerpo;
    try { cuerpo = JSON.parse($('courier-json-2').value); }
    catch(e) { $('courier-validacion-2').textContent = 'El texto no es un JSON válido: ' + e.message; b.disabled = false; return; }
    if (!cuerpo || typeof cuerpo !== 'object' || Array.isArray(cuerpo)) { $('courier-validacion-2').textContent = 'La API 2 recibe un objeto: { "tracking": "...", "accion": "CANCELAR" | "REINTENTAR" }.'; b.disabled = false; return; }
    cuerpo.simular = true;
    try { var r = await api('/admin/entregas/flujo', 'POST', cuerpo); $('courier-validacion-2').textContent = 'Formato correcto · HTTP 200 · ' + (r.detalle || '') + '\nNo se cambió nada.\n\n' + JSON.stringify(r, null, 2); }
    catch(e) { $('courier-validacion-2').textContent = e.message + (e.datos ? '\n\n' + JSON.stringify(e.datos, null, 2) : ''); }
    finally { b.disabled = false; }
  };
  $('courier-copiar-clave').onclick = function() { copiar($('courier-secreto').textContent); };
  function ocultar() { $('courier-secreto').textContent = ''; $('courier-secreto-titulo').textContent = ''; $('courier-nueva').hidden = true; }
  $('courier-ocultar').onclick = ocultar;
  window.addEventListener('pagehide', ocultar);
  window.addEventListener('pageshow', function(e) { if (e.persisted) ocultar(); });
  function mostrar(r) { ocultar(); $('courier-secreto-titulo').textContent = 'Copia ahora la clave de «' + r.registro.nombre + '»'; $('courier-secreto').textContent = r.clave; $('courier-nueva').hidden = false; }
  function estadoClave(c) { return c.revocadaAt ? 'Revocada' : c.venceAt && new Date(c.venceAt) <= new Date() ? 'Vencida' : c.desactivadaAt ? 'Desactivada' : 'Activa'; }
  function fecha(f) { return f ? new Date(f).toLocaleString('es-PE') : 'No se acaba nunca'; }
  var calcularVencimiento = ${calcularVencimientoClave.toString()};
  function cambiarVigencia() { var manual = $('courier-vigencia').value === 'fecha'; $('courier-fecha-campo').hidden = !manual; $('courier-vence').required = manual; }
  $('courier-vigencia').onchange = cambiarVigencia;
  function cancelar() { editando = null; editandoClave = null; $('courier-form').reset(); ponerCasillas(null); cambiarVigencia(); $('courier-crear').textContent = 'Crear clave'; $('courier-cancelar').hidden = true; }
  $('courier-cancelar').onclick = cancelar;
  $('courier-descargar').onclick = function() {
    var url = URL.createObjectURL(new Blob([ejemplo], {type:'application/json'}));
    var a = document.createElement('a'); a.href = url; a.download = 'pedido-gsg-ejemplo.json'; a.click(); URL.revokeObjectURL(url);
  };
  $('courier-ejemplo').onclick = function() { $('courier-json').value = ejemplo; $('courier-validacion').textContent = ''; };
  async function cargar() {
    try {
      var claves = await api('/admin/claves-api');
      var activas = claves.filter(function(c) { return estadoClave(c) === 'Activa' && (c.permisos || []).some(function(p) { return p === '*' || p === 'entregas:gestionar'; }); });
      $('courier-claves').innerHTML = claves.length ? '<table><thead><tr><th>Nombre / identificador</th><th>Permisos</th><th>Creación / vencimiento</th><th>Último uso</th><th>Estado</th><th>Acciones</th></tr></thead><tbody>' + claves.map(function(c) {
        var estado = estadoClave(c);
        var falta = c.revocadaAt ? [] : faltan(c);
        var permisos = permisosDe(c) + (falta.length ? '<br><span class="chip tono-ambar">Le falta: ' + falta.map(function(p) { return esc(p.api); }).join(', ') + '</span>' : '');
        return '<tr><td><b>' + esc(c.nombre) + '</b><br><small>' + esc(c.id) + '</small></td><td>' + permisos + '</td><td>' + esc(fecha(c.createdAt)) + '<br>' + esc(fecha(c.venceAt)) + '</td><td>' + esc(c.ultimoUsoAt ? fecha(c.ultimoUsoAt) : 'Nunca se usó') + '</td><td>' + estado + '</td><td>' + (c.revocadaAt ? '' : (falta.length ? '<button class="btn sm primario" data-accion="al-dia" data-id="' + esc(c.id) + '">Poner al día</button> ' : '') + '<button class="btn sm" data-accion="estado" data-id="' + esc(c.id) + '" ' + (estado === 'Vencida' ? 'disabled' : '') + '>' + (c.desactivadaAt ? 'Activar' : 'Desactivar') + '</button> <button class="btn sm" data-accion="renovar" data-id="' + esc(c.id) + '">Renovar</button> <button class="btn sm" data-accion="editar" data-id="' + esc(c.id) + '">Editar</button> ') + '<button class="btn sm peligro" data-accion="eliminar" data-id="' + esc(c.id) + '">Eliminar</button></td></tr>';
      }).join('') + '</tbody></table>' : '<p>No hay claves creadas.</p>';
      $('courier-claves').querySelectorAll('[data-accion]').forEach(function(b) {
        b.onclick = async function() {
          if (ocupada) return;
          var c = claves.find(function(c) { return c.id === b.dataset.id; });
          if (b.dataset.accion === 'editar') {
            editando = c.id; editandoClave = c; $('courier-nombre').value = c.nombre; ponerCasillas(c);
            $('courier-vigencia').value = c.venceAt ? 'fecha' : 'nunca';
            var vencimiento = c.venceAt ? new Date(c.venceAt) : null;
            var dos = function(n) { return String(n).padStart(2, '0'); };
            $('courier-vence').value = vencimiento ? dos(vencimiento.getDate()) + '/' + dos(vencimiento.getMonth()+1) + '/' + vencimiento.getFullYear() + ' ' + dos(vencimiento.getHours()) + ':' + dos(vencimiento.getMinutes()) : '';
            cambiarVigencia();

            $('courier-crear').textContent = 'Guardar cambios'; $('courier-cancelar').hidden = false; $('courier-nombre').focus(); return;
          }
          var accion = b.dataset.accion;
          if (accion === 'al-dia') {
            var nuevos = faltan(c).map(function(p) { return p.api; }).join(', ');
            if (!(await confirmarDialogo({titulo:'Poner al día «' + c.nombre + '»', texto:'Se le añade: ' + nuevos + '. La clave no cambia: GSG sigue usando la misma y vale al instante.', boton:'Poner al día'}))) return;
            ocupada = true; b.disabled = true;
            try {
              await api('/admin/claves-api/' + encodeURIComponent(c.id) + '/poner-al-dia', 'POST', {});
              cancelar(); aviso('Listo: «' + c.nombre + '» ya puede usar ' + nuevos + ' con la misma clave.'); await cargar();
            } catch(e) { aviso(e.message); } finally { ocupada = false; b.disabled = false; }
            return;
          }
          var nombre;
          if (accion === 'eliminar') { nombre = window.prompt('Eliminar definitivamente «' + c.nombre + '». Escribe su nombre exacto para confirmar.'); if (nombre !== c.nombre) { aviso('Eliminación cancelada: el nombre no coincide.'); return; } }
          else if (!(await confirmarDialogo({titulo:accion === 'renovar' ? 'Renovar clave' : c.desactivadaAt ? 'Activar clave' : 'Desactivar clave',texto:accion === 'renovar' ? 'La clave anterior dejará de funcionar. Guarda la nueva y actualízala en el sistema externo.' : c.desactivadaAt ? 'Esta integración recuperará sus permisos.' : 'Las próximas peticiones con esta clave serán rechazadas.',boton:'Confirmar',peligro:true}))) return;
          ocupada = true; b.disabled = true;
          try {
            ocultar();
            if (accion === 'renovar') mostrar(await api('/admin/claves-api/' + encodeURIComponent(c.id) + '/renovar', 'POST', {}));
            else if (accion === 'eliminar') await api('/admin/claves-api/' + encodeURIComponent(c.id) + '/eliminar', 'POST', {nombre:nombre});
            else await api('/admin/claves-api/' + encodeURIComponent(c.id), 'PATCH', {activo:!!c.desactivadaAt});
            cancelar(); aviso('Cambio guardado.'); await cargar();
          } catch(e) { aviso(e.message); } finally { ocupada = false; b.disabled = false; }
        };
      });
      var estado = $('courier-estado');
      if (estado) estado.textContent = activas.length ? 'Clave activa: listo para recibir pedidos. Falta comprobar una llamada de Courier.' : 'Pendiente: crea una clave y compártela con Courier.';
      try {
        var gsg = await api('/admin/gsg');
        var llamadas = (gsg.bitacora || []).filter(function(l) { return /^POST \/api\/v1\/(entregas|flujo)(?:\?|\s|$)/.test(l.que) || /\/admin\/entregas\/flujo/.test(l.que); });
        var cualApi = function(l) { return /\/flujo/.test(l.que) ? 'API 2 · Cancelar o reintentar' : 'API 1 · Recibir pedidos'; };
        $('courier-bitacora').innerHTML = llamadas.length ? '<table><thead><tr><th>Fecha</th><th>API</th><th>Respuesta</th><th>Resultado</th><th>Origen</th></tr></thead><tbody>' + llamadas.map(function(l) { var st = Number(l.status) || 0; var tono = st >= 500 ? 'rojo' : st >= 400 ? 'ambar' : st ? 'verde' : 'gris'; var api2 = /\/flujo/.test(l.que); return '<tr><td class="nowrap suave">' + esc(new Date(l.en).toLocaleString('es-PE')) + '</td><td class="nowrap"><span class="courier-api">' + (api2 ? 'API 2' : 'API 1') + '</span> ' + esc(cualApi(l).replace(/^API \d · /, '')) + '</td><td><span class="chip tono-' + tono + '">' + esc(l.status) + '</span></td><td>' + esc(l.resultado) + '</td><td class="suave">' + esc(l.quien) + (/\/admin\//.test(l.que) ? ' <span class="chip tono-azul sin-punto">prueba</span>' : '') + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="vacio compacto"><h3>Todavía no hay llamadas</h3><p>Aparecerán aquí cuando GSG llame a la API 1 o a la API 2.</p></div>';
        if (window.filtroDeTabla) window.filtroDeTabla($('courier-bitacora'));
        if (estado && llamadas.some(function(l) { return l.status === 201; })) estado.textContent = activas.length ? 'Recepción comprobada: ya se crearon pedidos desde la API.' : 'Hay recepciones anteriores; crea una clave activa para seguir recibiendo.';
      } catch(e) { $('courier-bitacora').textContent = 'Historial no disponible: ' + e.message; }
    } catch(e) { aviso(e.message); if ($('courier-estado')) $('courier-estado').textContent = 'No se pudo consultar el estado.'; }
  }
  $('courier-form').onsubmit = async function(e) {
    e.preventDefault(); if (ocupada) return;


    var venceAt;
    try { venceAt = calcularVencimiento($('courier-vigencia').value, $('courier-vence').value); } catch(e) { aviso(e.message); return; }
    var body = {nombre:$('courier-nombre').value.trim(), venceAt:venceAt};
    // Al editar se conservan los permisos que la clave tenga fuera del paquete de GSG.
    if (!editandoClave || !accesoTotal(editandoClave)) {
      // Los retirados (p. ej. embed:emitir) ya no valen: reenviarlos haría rechazar el cambio entero.
      var otros = editandoClave ? editandoClave.permisos.filter(function(p) { return EN_PAQUETE.indexOf(p) < 0 && VALIDOS.indexOf(p) >= 0; }) : [];
      body.permisos = marcados().concat(otros);
      if (!body.permisos.length) { aviso('Marca al menos un permiso: sin ninguno, la clave no podría usar ninguna API.'); return; }
    }
    ocupada = true; $('courier-crear').disabled = true;
    try {
      ocultar();
      var r = await api('/admin/claves-api' + (editando ? '/' + encodeURIComponent(editando) : ''), editando ? 'PATCH' : 'POST', body);
      if (r.clave) mostrar(r);
      cancelar(); aviso('Guardado.'); await cargar();
    } catch(e) { aviso(e.message); } finally { ocupada = false; $('courier-crear').disabled = false; }
  };
  $('courier-validar').onclick = async function() {
    var b = this; b.disabled = true;
    var body;
    try { body = JSON.parse($('courier-json').value); }
    catch(e) { $('courier-validacion').textContent = 'El texto no es un JSON válido: ' + e.message; b.disabled = false; return; }
    try { var r = await api('/admin/gsg-courier/validar', 'POST', body); $('courier-validacion').textContent = 'HTTP 200 · ' + (r.detalle || '') + '\n' + JSON.stringify(r, null, 2); }
    catch(e) {
      var lineas = [e.message];
      if (e.datos) lineas.push(JSON.stringify(e.datos, null, 2));
      $('courier-validacion').textContent = lineas.join('\n');
    } finally { b.disabled = false; }
  };
  $('courier-refrescar').onclick = cargar;
  $('np-flujo-form').onsubmit = async function(e) {
    e.preventDefault();
    var cuerpo = { tracking: $('np-tracking').value.trim(), accion: $('np-accion').value, simular: $('np-simular').checked };
    if ($('np-telefono').value.trim()) cuerpo.telefono = $('np-telefono').value.trim();
    if (!cuerpo.simular && !(await confirmarDialogo({ titulo: cuerpo.accion === 'CANCELAR' ? 'Cancelar el pedido de verdad' : 'Reintentar de verdad', texto: 'No es una simulación: ' + (cuerpo.accion === 'CANCELAR' ? 'el pedido ' + cuerpo.tracking + ' se cancelará.' : 'al cliente de ' + cuerpo.tracking + ' se le volverá a escribir.'), boton: 'Enviar', peligro: cuerpo.accion === 'CANCELAR' }))) return;
    var b = $('np-flujo-enviar'); b.disabled = true;
    $('np-flujo-resultado').textContent = 'Enviando…';
    try { var r = await api('/admin/entregas/flujo', 'POST', cuerpo); $('np-flujo-resultado').textContent = 'HTTP 200 · ' + (r.detalle || '') + '\n\n' + JSON.stringify(r, null, 2); }
    catch(err) { $('np-flujo-resultado').textContent = err.message + (err.datos ? '\n\n' + JSON.stringify(err.datos, null, 2) : ''); }
    finally { b.disabled = false; cargar(); }
  };
  cargar();

  /* --- Webhook de WhatsApp Business API (Meta) ----------------------------- */
  var RESULTADO_META = { verificado: ['verde', 'Meta verificó'], verificacion_fallida: ['rojo', 'Verificación rechazada'], recibido: ['verde', 'Aviso recibido'], firma_invalida: ['rojo', 'Firma inválida'], sin_secreto: ['ambar', 'Sin clave secreta'] };
  function fechaMeta(iso) { return iso ? new Date(iso).toLocaleString('es-PE') : ''; }
  function metaMsg(t, rojo) { var el = $('meta-estado'); el.textContent = t || ''; el.style.color = rojo ? '#b42318' : ''; }
  /* La respuesta de cada boton sale justo debajo de el (url, token, secret). */
  var avisoTimers = {};
  function metaAviso(cual, t, mal) {
    var el = $('meta-aviso-' + cual); if (!el) return;
    t = String(t || '').replace(/^HTTP \d+ · /, '');
    el.textContent = t; el.className = 'meta-aviso ' + (mal ? 'mal' : 'ok'); el.hidden = !t;
    clearTimeout(avisoTimers[cual]);
    if (t && !mal) avisoTimers[cual] = setTimeout(function () { el.hidden = true; }, 8000);
  }
  async function conBoton(boton, texto, fn) {
    var antes = boton.textContent; boton.disabled = true; boton.textContent = texto;
    try { return await fn(); } finally { boton.disabled = false; boton.textContent = antes; }
  }
  function pintarMeta(d) {
    $('meta-url').value = d.url;
    if (document.activeElement !== $('meta-token')) $('meta-token').value = d.verifyToken || '';
    var https = $('meta-https');
    https.hidden = d.publicoHttps;
    if (!d.publicoHttps) https.textContent = 'Esta instalación no tiene una dirección https pública (' + d.url + '). Meta solo llama a direcciones https: en producción la URL será la del dominio.';
    $('meta-secret-estado').textContent = d.conAppSecret ? '✓ Clave guardada (termina en …' + d.appSecretFinal + '). Escribe otra solo si cambió.' : (d.setup.conAppSecret ? 'Aquí no hay una guardada, pero se usa la de Conexión (/setup), que ya tiene la de Meta.' : 'Todavía no hay ninguna guardada: sin ella se rechazan los avisos.');
    $('meta-secret-estado').className = 'meta-secret-estado' + (d.conAppSecret || d.setup.conAppSecret ? ' guardada' : '');
    $('meta-quitar-secret').hidden = !d.conAppSecret;
    $('meta-campos').innerHTML = d.campos.map(function (c) { return '<tr><td><code>' + esc(c.campo) + '</code></td><td>' + esc(c.para) + '</td><td>' + (c.obligatorio ? '<span class="chip tono-azul sin-punto">Necesario</span>' : '<span class="chip tono-gris sin-punto">Recomendado</span>') + '</td></tr>'; }).join('');
    var chip = $('meta-chip'), e = d.estado || {};
    if (d.listo) { chip.className = 'chip tono-verde'; chip.textContent = 'Verificado por Meta'; }
    else if (!d.verifyToken && !d.conAppSecret) { chip.className = 'chip tono-gris'; chip.textContent = 'Sin configurar'; }
    else { chip.className = 'chip tono-ambar'; chip.textContent = e.verificadoEn ? 'Falta la clave secreta' : 'Esperando a que Meta verifique'; }
    var resumen = [];
    if (e.verificadoEn) resumen.push('Meta verificó el webhook el ' + fechaMeta(e.verificadoEn) + '.');
    if (e.ultimoAvisoEn) resumen.push('Último aviso de Meta: ' + fechaMeta(e.ultimoAvisoEn) + ' (' + (e.ultimoAvisoCampos || '') + ').');
    if (e.ultimoRechazoEn) resumen.push('Último rechazo: ' + fechaMeta(e.ultimoRechazoEn) + ' — ' + (e.ultimoRechazo || '') + '.');
    if (!$('meta-pasos').innerHTML) metaMsg(resumen.join(' ') || 'Meta todavía no ha llamado a este webhook.');
    $('meta-eventos').innerHTML = d.eventos.length ? '<table><thead><tr><th>Fecha</th><th>Qué pasó</th><th>Detalle</th></tr></thead><tbody>' + d.eventos.map(function (ev) { var r = RESULTADO_META[ev.resultado] || ['gris', ev.resultado]; return '<tr><td class="nowrap suave">' + esc(fechaMeta(ev.en)) + '</td><td><span class="chip tono-' + r[0] + '">' + esc(r[1]) + '</span>' + (ev.prueba ? ' <span class="chip tono-azul sin-punto">prueba</span>' : '') + '</td><td>' + esc(ev.detalle) + '</td></tr>'; }).join('') + '</tbody></table>' : '<div class="vacio compacto"><h3>Todavía no llegó nada</h3><p>Aparecerá aquí cuando Meta verifique el webhook o mande un aviso.</p></div>';
  }
  async function cargarMeta() { if (!$('webhook-meta')) return; try { pintarMeta(await api('/admin/webhook-meta')); } catch (e) { metaMsg(e.message, true); } }
  if ($('webhook-meta')) {
    $('meta-copiar-url').onclick = function () { copiar($('meta-url').value); metaAviso('url', 'URL copiada. Pégala en Meta como «URL de devolución de llamada».'); };
    $('meta-copiar-token').onclick = function () { if (!$('meta-token').value) { metaAviso('token', 'Primero genera o escribe un token.', true); return; } copiar($('meta-token').value); metaAviso('token', 'Token copiado. Pégalo en Meta como «Token de verificación».'); };
    $('meta-generar').onclick = async function () {
      if ($('meta-token').value && !window.confirm('¿Cambiar el verify token? Habrá que pegar el nuevo en Meta y volver a verificar.')) return;
      var b = this;
      await conBoton(b, 'Generando…', async function () {
        try { $('meta-pasos').innerHTML = ''; pintarMeta(await api('/admin/webhook-meta/generar-token', 'POST', {})); metaAviso('token', 'Token nuevo generado y guardado. Cópialo y pégalo en Meta como «Token de verificación».'); } catch (e) { metaAviso('token', e.message, true); }
      });
    };
    $('meta-guardar-token').onclick = async function () {
      var b = this;
      await conBoton(b, 'Guardando…', async function () {
        try { $('meta-pasos').innerHTML = ''; pintarMeta(await api('/admin/webhook-meta', 'POST', { verifyToken: $('meta-token').value.trim() })); metaAviso('token', 'Token guardado.'); } catch (e) { metaAviso('token', e.message, true); }
      });
    };
    $('meta-guardar-secret').onclick = async function () {
      var v = $('meta-secret').value.trim();
      if (!v) { metaAviso('secret', 'Pega primero la clave secreta de la app en el campo de arriba.', true); $('meta-secret').focus(); return; }
      var b = this;
      await conBoton(b, 'Guardando…', async function () {
        try {
          var d = await api('/admin/webhook-meta', 'POST', { appSecret: v });
          $('meta-pasos').innerHTML = ''; pintarMeta(d); $('meta-secret').value = '';
          metaAviso('secret', 'Clave secreta guardada (termina en …' + (d.appSecretFinal || '') + '). Ya se pueden comprobar los avisos de Meta.');
        } catch (e) { metaAviso('secret', e.message, true); }
      });
    };
    $('meta-quitar-secret').onclick = async function () {
      if (!window.confirm('¿Quitar la clave secreta? Se rechazarán los avisos de Meta hasta que pongas otra (salvo que Conexión tenga una).')) return;
      var b = this;
      await conBoton(b, 'Quitando…', async function () {
        try { pintarMeta(await api('/admin/webhook-meta', 'POST', { quitarAppSecret: true })); metaAviso('secret', 'Clave secreta quitada.'); } catch (e) { metaAviso('secret', e.message, true); }
      });
    };
    $('meta-probar').onclick = async function () {
      metaMsg('Probando…');
      try {
        var r = await api('/admin/webhook-meta/probar', 'POST', {});
        $('meta-pasos').innerHTML = '<ul class="lista-pasos">' + r.pasos.map(function (p) { return '<li><span class="chip tono-' + (p.ok ? 'verde' : 'rojo') + '">' + (p.ok ? 'Bien' : 'Falta') + '</span> <b>' + esc(p.paso) + ':</b> ' + esc(p.detalle) + '</li>'; }).join('') + '</ul>';
        pintarMeta(r);
        metaMsg(r.ok ? 'Todo listo de nuestro lado. Falta que Meta verifique desde su panel (botón «Verificar y guardar»).' : 'Hay algo por completar: mira la lista de arriba.', !r.ok);
      } catch (e) { metaMsg(e.message, true); }
    };
    cargarMeta();
    setInterval(function () { if (!document.hidden && !$('webhook-meta').hidden) cargarMeta(); }, 15000);
  }
  /* Pestañas: #t-<pestaña>, o el ancla de un bloque (#courier-campos) abre la suya. */
  function mostrarPestana() {
    var h = location.hash.slice(1), pestana = 'resumen', destino = null;
    if (h.indexOf('t-') === 0) pestana = h.slice(2);
    else if (h) { destino = document.getElementById(h); var dueno = destino && destino.closest('[data-na]'); if (dueno) pestana = dueno.getAttribute('data-na'); }
    if (!document.querySelector('.na-pestanas a[data-na="' + pestana + '"]')) pestana = 'resumen';
    document.querySelectorAll('.courier-grid > [data-na]').forEach(function (s) { s.hidden = s.getAttribute('data-na') !== pestana; });
    document.querySelectorAll('.na-pestanas a[data-na]').forEach(function (a) {
      var activa = a.getAttribute('data-na') === pestana;
      a.classList.toggle('activa', activa);
      if (activa) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
    });
    if (destino && destino.scrollIntoView) destino.scrollIntoView({ block: 'start' }); else if (window.scrollTo) window.scrollTo(0, 0);
  }
  /* «Avisos a GSG»: cada webhook con sus eventos para marcar. */
  function avisosMsg(t, mal) { var el = $('avisos-aviso'); el.hidden = !t; el.textContent = t || ''; el.style.color = mal ? '#b91c1c' : ''; }
  function pintarAvisos(d) {
    var eventos = d.eventos || [];
    if (!d.webhooks || !d.webhooks.length) {
      $('avisos-lista').innerHTML = '<div class="vacio compacto"><h3>GSG todavía no registró ninguna dirección</h3><p>GSG la registra con <code>POST /api/v1/webhooks</code> (con su clave). Cuando exista, aparecerá aquí para elegir sus avisos.</p></div>';
      return;
    }
    $('avisos-lista').innerHTML = d.webhooks.map(function (w) {
      var todos = (w.eventos || []).indexOf('*') >= 0;
      var tiene = todos || (w.eventos || []).indexOf('mensaje.estado') >= 0;
      var estado = w.activo ? 'Activo' : ('Apagado' + (w.motivoPausa ? ': ' + w.motivoPausa : ''));
      return '<div class="av-hook" data-id="' + esc(w.id) + '">' +
        '<h3>' + esc(w.descripcion || w.url) + (tiene ? '<span class="av-ok">recibe mensaje.estado</span>' : '<span class="av-falta">sin mensaje.estado</span>') + '</h3>' +
        '<p class="av-meta">' + esc(w.url) + ' · ' + esc(estado) + (w.ultimoOkAt ? ' · último aviso recibido por GSG: ' + esc(new Date(w.ultimoOkAt).toLocaleString('es-PE')) : '') + '</p>' +
        '<label class="av-ev av-todos"><input type="checkbox" data-todos' + (todos ? ' checked' : '') + '><span><b>Todos los avisos</b><br>Incluye los que se agreguen en el futuro.</span></label>' +
        '<div class="av-eventos">' + eventos.map(function (e) {
          var marcado = todos || (w.eventos || []).indexOf(e.nombre) >= 0;
          return '<label class="av-ev' + (e.nombre === 'mensaje.estado' ? ' destacado' : '') + '"><input type="checkbox" data-evento="' + esc(e.nombre) + '"' + (marcado ? ' checked' : '') + (todos ? ' disabled' : '') + '><span><code>' + esc(e.nombre) + '</code><br>' + esc(e.descripcion) + '</span></label>';
        }).join('') + '</div>' +
        '<div class="courier-actions"><button class="btn primario" type="button" data-guardar>Guardar avisos</button>' +
        (tiene ? '' : '<button class="btn" type="button" data-agregar-estado>Agregar solo mensaje.estado</button>') + '</div></div>';
    }).join('');
    document.querySelectorAll('.av-hook').forEach(function (caja) {
      var id = caja.getAttribute('data-id');
      var todosBox = caja.querySelector('[data-todos]');
      var cajas = function () { return Array.prototype.slice.call(caja.querySelectorAll('[data-evento]')); };
      todosBox.onchange = function () { cajas().forEach(function (x) { x.disabled = todosBox.checked; if (todosBox.checked) x.checked = true; }); };
      var guardar = async function (lista, boton) {
        boton.disabled = true;
        try {
          await api('/admin/webhooks-gsg/' + encodeURIComponent(id) + '/eventos', 'POST', { eventos: lista });
          avisosMsg('Guardado: GSG ya recibe estos avisos en ' + (caja.querySelector('.av-meta').textContent.split(' · ')[0]) + '.');
          await cargarAvisos();
        } catch (e) { avisosMsg(e.message, true); boton.disabled = false; }
      };
      caja.querySelector('[data-guardar]').onclick = function () {
        var lista = todosBox.checked ? ['*'] : cajas().filter(function (x) { return x.checked; }).map(function (x) { return x.getAttribute('data-evento'); });
        guardar(lista, this);
      };
      var agregar = caja.querySelector('[data-agregar-estado]');
      if (agregar) agregar.onclick = function () {
        var lista = cajas().filter(function (x) { return x.checked; }).map(function (x) { return x.getAttribute('data-evento'); });
        if (lista.indexOf('mensaje.estado') < 0) lista.push('mensaje.estado');
        guardar(lista, this);
      };
    });
  }
  async function cargarAvisos() {
    if (!$('avisos-gsg')) return;
    try { pintarAvisos(await api('/admin/webhooks-gsg')); } catch (e) { avisosMsg(e.message, true); }
  }
  if ($('avisos-gsg')) {
    $('avisos-refrescar').onclick = function () { avisosMsg(''); cargarAvisos(); };
    cargarAvisos();
  }
  /* «Webhook de rutas»: dirección, secreto, prueba, rutas cerradas y bitácora. */
  var RESULTADO_RW = { recibido: 'Procesando', aplicado: 'Aplicado', sin_pedidos: 'Sin pedidos aún', ignorado_viejo: 'Ignorado (viejo)', error: 'Error' };
  function rwMsg(t, mal) { var el = $('rw-aviso'); el.hidden = !t; el.textContent = t || ''; el.style.color = mal ? '#b91c1c' : ''; }
  function fechaRw(v) { try { return new Date(v).toLocaleString('es-PE', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' }); } catch (e) { return String(v || ''); } }
  var rwConfirmar = false;
  function pintarRutas(d) {
    $('rw-url').value = d.url;
    $('rw-secreto-estado').innerHTML = d.secreto.configurado
      ? 'Secreto vigente: <code>whr_…' + esc(d.secreto.ultimos) + '</code>, generado el ' + esc(fechaRw(d.secreto.creadoAt)) + '. Si lo perdiste, genera otro: el anterior deja de valer.'
      : '<b>Todavía no hay secreto:</b> el webhook contesta 503 hasta que generes uno.';
    $('rw-generar').textContent = d.secreto.configurado ? 'Generar otro secreto' : 'Generar secreto';
    $('rw-rutas').innerHTML = d.rutas.length
      ? '<table><thead><tr><th>Ruta</th><th>Estado</th><th>Chats cerrados</th><th>Cambió</th><th></th></tr></thead><tbody>' + d.rutas.map(function (r) {
          return '<tr><td><b>' + esc(r.rutaTexto) + '</b></td><td><span class="rw-chip ' + (r.activa ? 'abierta' : 'cerrada') + '">' + esc(r.estado) + '</span></td><td>' + esc(r.chatsCerrados) + '</td><td class="nowrap suave">' + esc(fechaRw(r.cambiadoAt)) + '</td><td>' + (r.activa ? '' : '<button class="btn sm" type="button" data-reactivar="' + esc(r.ruta) + '">Reactivar a mano</button>') + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="vacio compacto"><h3>Todavía no llegó ningún aviso de ruta</h3><p>Aparecerán aquí las rutas y cuántos chats tiene cerrados cada una.</p></div>';
    $('rw-eventos').innerHTML = d.eventos.length
      ? '<table><thead><tr><th>Llegó</th><th>Ruta</th><th>Estado</th><th>Resultado</th><th>Chats</th><th>Detalle</th></tr></thead><tbody>' + d.eventos.map(function (e) {
          return '<tr><td class="nowrap suave">' + esc(fechaRw(e.recibidoAt)) + '</td><td>' + esc(e.rutaTexto) + '</td><td>' + esc(e.estado || '') + '</td><td><span class="rw-chip ' + esc(e.resultado) + '">' + esc(RESULTADO_RW[e.resultado] || e.resultado) + '</span>' + (e.prueba ? ' <span class="chip tono-azul sin-punto">prueba</span>' : '') + '</td><td>' + esc(e.chats) + '</td><td>' + esc(e.detalle || '') + '</td></tr>';
        }).join('') + '</tbody></table>'
      : '<div class="vacio compacto"><h3>Nada todavía</h3><p>Cada aviso que llegue (o cada prueba) queda aquí con lo que se hizo.</p></div>';
    document.querySelectorAll('[data-reactivar]').forEach(function (b) {
      b.onclick = async function () {
        b.disabled = true;
        try { var r = await api('/admin/rutas-webhook/reactivar', 'POST', { ruta: b.getAttribute('data-reactivar') }); rwMsg('Reactivada: ' + r.detalle); await cargarRutas(); }
        catch (e) { rwMsg(e.message, true); b.disabled = false; }
      };
    });
  }
  async function cargarRutas() {
    if (!$('rutas-webhook')) return;
    try { pintarRutas(await api('/admin/rutas-webhook')); } catch (e) { rwMsg(e.message, true); }
  }
  async function copiarRw(texto) {
    try { await navigator.clipboard.writeText(texto); rwMsg('Copiado.'); }
    catch (e) { rwMsg('Selecciona y copia el texto a mano; el navegador no permitió copiar.'); }
  }
  if ($('rutas-webhook')) {
    $('rw-refrescar').onclick = function () { rwMsg(''); cargarRutas(); };
    $('rw-copiar-url').onclick = function () { copiarRw($('rw-url').value); };
    $('rw-copiar-secreto').onclick = function () { copiarRw($('rw-secreto').textContent); };
    $('rw-ocultar').onclick = function () { $('rw-secreto-nuevo').hidden = true; $('rw-secreto').textContent = ''; };
    $('rw-generar').onclick = async function () {
      var boton = this;
      var hay = /vigente/.test($('rw-secreto-estado').textContent);
      if (hay && !rwConfirmar) { rwConfirmar = true; boton.textContent = '¿Seguro? El secreto actual deja de valer: pulsa otra vez'; return; }
      rwConfirmar = false; boton.disabled = true;
      try { var r = await api('/admin/rutas-webhook/secreto', 'POST', {}); $('rw-secreto').textContent = r.secreto; $('rw-secreto-nuevo').hidden = false; await cargarRutas(); }
      catch (e) { rwMsg(e.message, true); }
      finally { boton.disabled = false; }
    };
    $('rw-probar').onclick = async function () {
      var boton = this;
      var ruta = $('rw-p-ruta').value.trim();
      if (!ruta) { rwMsg('Escribe el código de la ruta.', true); return; }
      var cuerpo = { ruta: ruta, estado: $('rw-p-estado').value };
      boton.disabled = true;
      try { var r = await api('/admin/rutas-webhook/probar', 'POST', cuerpo); rwMsg(r.resultados.map(function (x) { return (RESULTADO_RW[x.resultado] || x.resultado) + ': ' + x.detalle; }).join(' · ')); await cargarRutas(); }
      catch (e) { rwMsg(e.message, true); }
      finally { boton.disabled = false; }
    };
    cargarRutas();
  }
  window.addEventListener('hashchange', mostrarPestana);
  mostrarPestana();
})();`,
  });
}
