# Conexión con GSG

Hay dos conexiones y dos claves distintas. No se mezclan.

| | Saliente: GSGchat → GSG | Entrante: GSG → GSGchat |
|---|---|---|
| Para qué | GSGchat le manda a GSG cada ubicación (y el resto de reportes) | GSG nos manda los pedidos del día |
| Quién genera la clave | **GSG** | **GSGchat** (Conexión → «Crear la clave para GSG») |
| Dónde se guarda | En GSGchat: pantalla Conexión (cifrada) o `GSG_API_KEY` en el `.env` de GSGchat | En el `.env` **de GSG**, no en el de GSGchat |
| Cabecera | `X-API-Key: <clave de GSG>` | `X-API-Key: <clave de GSGchat>` |

En las dos, la clave va en la cabecera `X-API-Key`. Nunca va en la URL ni en el cuerpo.

GSGchat **nunca le pide nada a GSG**: ni la lista del día (no existe `GET /reparto/pendientes`), ni de forma automática cada pocos minutos, ni con un botón, ni al probar la conexión, ni para verificar el contrato o cerrar el día. Los pedidos entran solo cuando GSG los manda a `POST /api/v1/entregas`. El primer mensaje a cada cliente es la plantilla de solicitud de ubicación rellenada con los datos que mandó GSG.

## Conexión saliente (GSGchat → GSG)

Tres campos, en Conexión (o en el `.env`):

| Pantalla | `.env` | Ejemplo |
|---|---|---|
| URL base de GSG | `GSG_URL` | `https://backend.developer.gsgcorp.pe/api/` |
| Ruta para enviar la ubicación | `GSG_LOCATION_PATH` | `v1/gsgchat/location` |
| API Key de GSG | `GSG_API_KEY` | (la da GSG) |

La URL final es la base + la ruta: `https://backend.developer.gsgcorp.pe/api/v1/gsgchat/location`.
La pantalla la enseña en vivo antes de guardar. Reglas (`unirUrlGsg` en `src/rutas/gsg.ts`):

- La base tiene que ser `http(s)://dominio...`, sin usuario ni clave, sin `?` ni `#`, sin segmentos `..`.
  Se conserva su camino (`/api/`) y se le pone barra final.
- La ruta es relativa: se quitan las barras del principio y del final y se juntan las dobles.
  Se rechaza una ruta absoluta (`http://…`, cualquier `esquema:`, `//host`), con `..` o `.`, con `?` o `#`, con espacios o con `\`.
- Si la configuración no vale, no se envía nada: los reportes se quedan pendientes con el error a la vista.

Tras guardar, la clave solo se ve enmascarada (`••••` y los últimos 4).

### Prueba de conexión

«Probar» no hace ninguna llamada a GSG. Revisa sin red que la URL base y la ruta sean válidas (las mismas
reglas de arriba) y que la API Key tenga buena forma (sin espacios, al menos 8 caracteres), y explica el
modelo: GSG manda los pedidos a `POST /api/v1/entregas` y GSGchat le manda la ubicación (`POST` a base + ruta,
con `X-API-Key`) y los demás reportes. Si GSG rechaza la clave (401/403), se ve en la cola de reportes.

### Cola de reportes

| Respuesta de GSG | Qué pasa |
|---|---|
| 2xx | `enviado` (solo con 2xx) |
| 401 / 403 | `fallido` con el motivo; la cola se para y no se reintenta sola hasta que cambie la configuración (URL, ruta o clave) o alguien pulse «Enviar ahora» / «Enviar a GSG» |
| 429, 408, 5xx, timeout, sin red | sigue `pendiente` y se reintenta en la siguiente pasada (cada minuto) |
| otro 4xx | `fallido` (las ubicaciones las vuelve a poner en cola el reenvío automático, hasta 10 intentos) |
| configuración no válida | sigue `pendiente` con el error; no sale nada |

Ningún error guardado contiene la clave.

### Las rutas de GSG (12/10)

GSG renombró su endpoint de ubicaciones: ahora es `send-location`, el viejo `sendLocation` ya no existe.
Los problemas van a `reported`. De los otros tres tipos (resumen, confirmación, entrega) GSG no tiene
endpoint todavía: no se mandan y no se reintentan, para no acumular 404 en la cola 24 horas.

### Compatibilidad con lo configurado antes

- La clave: si no hay `GSG_API_KEY` se lee `GSG_TOKEN`; si no hay `gsg.apiKey` guardada se lee `gsg.token`
  (cifrada). Al guardar una nueva desde la pantalla, `gsg.token` se borra.
- La URL completa de antes (`urlUbicacion` guardada o `GSG_SEND_LOCATION_URL`) se convierte a base + ruta
  solo si es inequívoco (`migrarUbicacionAntigua`):
  1. Sin URL antigua: base = la dirección (sin `/send-location` ni el viejo `/sendLocation` si lo tenía), ruta = `send-location`.
  2. La URL antigua empieza por la dirección + `/`: base = la dirección, ruta = el resto.
  3. Si no, se parte por `/api/` cuando aparece una sola vez y la dirección no apunta a otro sitio.
  En otro caso, la pantalla y el estado muestran el error y no se envía nada hasta escribir la base y la ruta.

## Números reportados (para GSG)

Cuando un pedido que manda GSG trae un teléfono o un tracking que no sirve, GSGchat lo guarda con su error
concreto en su bandeja de números reportados. Se guarda **una sola vez por tracking + error**: no en cada reintento
ni en cada pasada del motor. Si GSG lo corrige y el mismo error vuelve después, se guarda otra vez.

Además, GSGchat **se lo manda a GSG** (desde el 12/10), junto con las incidencias del reparto (número sin
WhatsApp, inválido, «no soy yo», rechaza, sin respuesta…): POST a la «Ruta para reportar problemas» de Conexión
con GSG (por ejemplo `v1/gsgchat/reported`; vacía = `incidencias`), con la API Key de GSG en `X-API-Key` y el
contrato del plan de GSG:

```json
{ "tracking": "GSG-E-240268", "tipo": "PROBLEMA", "motivo": "TELEFONO_MAL",
  "codigo": "numero_invalido", "queHacer": "Corrige el número del cliente y vuelve a mandar el pedido.",
  "comentario": "Número inválido: no tiene WhatsApp: el número 999999999 no tiene una cuenta de WhatsApp",
  "telefonoOrigen": "51999999999", "fechaMensaje": "2026-10-12T18:40:00.000Z",
  "eventoId": "gsgchat-GSG-E-240268-sin_whatsapp-2026-10-12" }
```

`motivo` es el catálogo de GSG (`TELEFONO_MAL`, `NO_RECONOCE_PEDIDO`, `RECHAZA`, `DIRECCION_MAL`, `REPROGRAMA`,
`OTRO`), y `codigo` el de GSGchat (los de la tabla de abajo): el motivo sirve para agrupar, el código dice qué
hacer, porque `TELEFONO_MAL` no distingue un número sin WhatsApp (pedir otro) de un fijo (pedir un celular).
El `eventoId` va también en `Idempotency-Key` y es uno por tracking + error + día: el mismo problema que
llega por el reparto y por la bandeja sale una sola vez. Lo enviado se ve en Conexión con GSG → «Lo que enviamos a GSG».

La bandeja sigue disponible: Luis (GSG) la lee con `GET /api/v1/reportados` y corrige con
`POST /api/v1/reportados/{tracking}/correccion` (o `PATCH`). Además, cada respuesta de `POST /api/v1/entregas` y
`GET /api/v1/trackings` trae los avisos `reportado` / `corregido`.

### Errores

| `error` | Cuándo |
|---|---|
| `telefono_invalido` | El teléfono no es un número (vacío, letras). El pedido no se guarda. |
| `numero_corto` | Al número le faltan dígitos (un celular tiene 9). El pedido no se guarda. |
| `numero_largo` | Al número le sobran dígitos. El pedido no se guarda. |
| `numero_fijo` | Es un teléfono fijo, sin WhatsApp. El pedido no se guarda. |
| `sin_whatsapp` | El número no tiene WhatsApp. A GSG le llega como `codigo: "numero_invalido"`, para que pueda editar el número. |
| `envio_fallido` | WhatsApp rechazó el mensaje y ya no se reintenta solo. |
| `tracking_falta` | El pedido llegó sin tracking (la llamada da 400). |
| `tracking_invalido` | El tracking tiene más de 60 caracteres o caracteres de control (la llamada da 400). |
| `tracking_duplicado` | El mismo tracking vino dos veces en la misma llamada con teléfonos distintos. Se guarda solo el primero. |
| `tracking_de_otro_pedido` | El tracking es de un pedido de hoy que ya está cerrado y viene con otro teléfono. Este no se guarda. Si el pedido sigue abierto, el otro teléfono es una corrección: se cambia y se le escribe al número nuevo (`telefonosCorregidos` en la respuesta). |
| `telefono_de_motorizado` | El teléfono es de un motorizado registrado, no de un cliente. No se guarda. |
| `no_soy_yo` | No es la persona: el cliente contestó que no hizo el pedido o que el número no es suyo. |

### Leer y corregir desde GSG

GSG lee la bandeja con `GET /api/v1/reportados` y corrige con `POST /api/v1/reportados/{tracking}/correccion`
(o `PATCH /api/v1/entregas/{referencia}` con el teléfono nuevo). Al corregir, lo pendiente de ese tracking pasa
a `corregido` y, si aún falta la ubicación, se le pide al número nuevo por el flujo normal.

Cada respuesta de `POST /api/v1/entregas`, del `PATCH` y de la corrección trae `whatsapp`: lo que **ya** se hizo
**hoy** con ese tracking o ese teléfono. Al cliente ya contactado no se le manda otro mensaje. Solo cuenta el
mismo día: el mismo cliente otro día es un intento de entrega nuevo y se le vuelve a escribir. `GET /api/v1/trackings`
da lo mismo para todos los trackings de un día; GSG lo lee cuando quiere y GSGchat nunca se lo empuja.

## Las notas de los chats (etiquetas) y cómo las ve GSG

En Chats, el botón «Etiquetar chats con IA» clasifica con la IA las conversaciones del día: cada chat queda con
**una nota**, la etiqueta del catálogo que dice qué necesita el cliente (reagendar, cambiar la ubicación, recibe
otra persona, sin novedad…). **El identificador es el número de WhatsApp, no un tracking**: un mismo cliente puede
tener varios pedidos o ninguno ese día. Si el cliente está guardado con dos formatos (`987654321` y
`51987654321`) es una sola conversación.

### Cómo la recibe GSG: en el historial que ya pide

GSG no recibe nada aparte. La nota viaja en la respuesta del **historial del chat**, la misma llamada que GSG ya
hace al abrir un chat (`GET /api/v1/historial?tracking=…`, o su alias `GET /api/v1/messages?chat_id=…`, con la
clave de permiso `conversaciones:leer`). Junto a `tracking`, `contacto` y `mensajes` llega:

```json
"nota": { "codigo": "reagendar_entrega", "nombre": "Reagendar entrega",
          "descripcion": "solicita entregar otro día.", "dia": "2026-10-28",
          "origen": "ia", "actualizadaEn": "2026-10-28T15:20:00.000Z" }
```

`codigo` y `nombre` son los del catálogo del negocio; `origen` es `ia` (la puso la IA), `manual` (una persona) o
`reglas` (el bot o el sistema, p. ej. al cambiar el cliente su ubicación). Es la **última** nota de ese WhatsApp: si se vuelve a
etiquetar, cambia. `null` si el chat aún no tiene ninguna (o la IA no pudo clasificarlo). En cuanto se guarda,
GSG la ve en la siguiente llamada: no hay envíos que fallen ni reintentos. Ver `src/api/v1/conversaciones-gsg.ts`
y la documentación de la API (`/api/v1/openapi.json`).

### Las fotos, videos, audios y documentos del chat (28/10)

GSGchat recibe las **fotos, audios (también notas de voz) y videos** del cliente: se guardan en el chat con su
archivo y nada más (no se transcriben, el bot no contesta y no cuentan como respuesta ni mueven el pedido). Los
documentos y stickers se ignoran. Los archivos se borran del disco a las 72 horas, con sus mensajes.

En el mismo historial, cada mensaje que lleva un archivo trae `archivo`; los demás, `null`:

```json
"archivo": { "url": "https://gsgchat.midominio.com/tienda/gsg/archivos/eyJj….firma",
             "tipo": "imagen", "mimeType": "image/jpeg", "nombre": null, "segundos": null,
             "bytes": 48213, "voz": false, "verUnaVez": false, "caducaEn": "2026-11-04T15:20:00.000Z" }
```

- `url` abre el fichero tal cual, **sin clave de API** (va firmada con `TRACKING_SECRET`): GSG la pone directo en
  un `<img>`, `<video>` o `<audio>`. La firma cubre el chat y el mensaje: no se puede cambiar para abrir otro.
- Caduca a los **7 días** (responde 410): cada vez que GSG pide el historial llegan enlaces nuevos.
- `tipo`: `imagen`, `video`, `audio`, `documento` o `sticker`. En un audio, `segundos` y `voz` (nota de voz).
- **Los audios no llevan transcripción** (regla del dueño, 28/10): se escuchan con `url`. Su `texto` sale como
  `(audio)`.
- Lo que llega por QR ya está en el disco (`.wa-media`). Con la API oficial de Meta el mensaje solo trae el id de
  Meta: la primera vez que se abre el enlace se baja de Meta y queda en el disco.
- Fotos, video, audio y PDF se abren en la página; cualquier otro documento (un HTML, un SVG) se **descarga**, para
  que un archivo del cliente no pueda ejecutar nada.

Ver `src/api/v1/archivos-gsg.ts`.

### ¿Le llegó el mensaje al cliente? `llegoAWhatsapp` (11/11)

**Lo que no sale por WhatsApp no sale en GSG (12/11).** Si WhatsApp rechaza un mensaje (más de 24 h sin que el
cliente escriba, límite de marketing de Meta, número sin WhatsApp…) o GSGchat lo frena, a GSG **no le llega nada**:

- El **historial** no lo trae. Si WhatsApp lo rechaza minutos después de aceptarlo, deja de aparecer en el historial.
- El webhook **`mensaje.estado`** no se manda para un mensaje que no llegó (`failed`), ni al flujo de eventos.
- No hay nota «Mensaje no llegó al cliente»: se quitó (la que haya quedado guardada tampoco sale en `nota`).
- En la **API 4** (`POST /api/v1/chat`) la respuesta dice que no salió (`ok: false` con su error), para que GSG no
  lo pinte. No queda en el chat de GSG.

GSGchat sí lo sigue viendo por dentro (el chat del panel y «Qué pasó con este mensaje»), y el reparto lo trata como
siempre (ver «El pedido» más abajo).

Cada mensaje **saliente** del historial trae:

| `llegoAWhatsapp` | `entrega.estado` | Qué pintar en GSG |
|---|---|---|
| `true` | `entregado` / `leido` | ✓✓ (le llegó) |
| `null` | `sin_confirmar` / `enviado` | 🕓 esperando confirmación de WhatsApp |

- Los mensajes del cliente (`entrante`) llevan `llegoAWhatsapp: null` y `entrega: null`.
- Un `null` que dura mucho lo avisa la propia `descripcion` (desde 30 minutos): teléfono apagado, sin internet o
  número que ya no usa WhatsApp. `minutosSinConfirmar` da la cifra.
- `estado` (sent, delivered, read, failed) sigue igual que antes, por compatibilidad; para decidir, usar
  `llegoAWhatsapp`.
- Lo mismo sale en `GET /api/v1/conversaciones/{telefono}`.
- **Al escribir** (`POST /api/v1/chat`): `estado: "enviado"` quiere decir «aceptado». La respuesta trae
  `llegoAWhatsapp: null` (todavía no se sabe); si quedó frenado o WhatsApp lo rechazó al momento, `ok: false` con el
  porqué, y GSG no lo pinta; si el proveedor no respondió, `null` y hay que mirar el historial antes de reenviarlo.
- **El aviso al momento:** el webhook `mensaje.estado` trae `llegoAWhatsapp` y `entrega` cuando el mensaje llegó o
  se leyó. Si WhatsApp lo rechaza (`failed`), no se manda: el mensaje simplemente desaparece del historial.
- **El pedido:** si el mensaje que no llegó era del reparto, ya no cuenta como intento: el pedido pasa a
  incidencia con el motivo (llega como cualquier incidencia del reparto) y el primer mensaje del pedido
  (`mensaje.estado` en `GET /api/v1/entregas`) queda `fallido`, con «Reintentar». Si fue un fallo pasajero de
  WhatsApp (131000, 131016, 130429), se reintenta solo a los 5 minutos. Ver `src/rutas/no-llego.ts`.

Ver `src/whatsapp/estado-entrega.ts` y `src/api/v1/entrega-mensajes.ts`.

(Hasta el 28/10 hubo además un envío aparte, un POST a una «Ruta para etiquetas de chats» de GSG con reintentos.
Se quitó: GSG lee la nota en el historial. Las columnas `sync_*` de la migración 014 quedan sin uso.)

### Cómo va un lote

1. **Captura.** Se reúnen los chats con actividad de hoy (zona del negocio), se agrupan por número normalizado
   y se guarda una copia de sus mensajes. El lote procesa esa copia: lo que entre mientras corre no cambia lo
   que se está clasificando. La copia se vacía a las 72 horas, como el chat.
2. **IA.** En segundo plano, cada número va a la IA con sus mensajes del día y el catálogo del negocio. La IA
   solo clasifica (no contesta al cliente) y devuelve el código de una etiqueta; si ninguna corresponde, `otro`.
3. **Validación.** El código tiene que estar en el catálogo. Se guarda con el número, el día, el lote y los
   mensajes procesados. Al volver a pulsar el botón **se leen los chats sin etiqueta y los que cambiaron** (nuevos,
   que la IA no pudo clasificar, o con mensajes nuevos o editados desde la última lectura): si la conversación
   siguió, la etiqueta se actualiza. Lo que no cambió no vuelve a la IA, salvo que su etiqueta ya no esté en el
   catálogo del negocio. Las notas puestas a mano o por el bot no se pisan. Si mientras la IA leía un chat una persona
   le puso la etiqueta a mano, se queda la de la persona.
4. **Error de IA.** Si la IA contesta un código que no está en el catálogo, algo que no es JSON o dos respuestas
   pegadas («No, espera…»), se le da **una** segunda oportunidad recordándole la lista exacta de códigos. Si
   tampoco, o si la IA falla, ese chat queda «Sin clasificar» (si ya tenía una etiqueta válida, la conserva). No se adivina por palabras clave: `otro`
   es solo lo que la IA asigna cuando ninguna etiqueta corresponde. El siguiente lote lo vuelve a intentar. Se le
   pide con temperatura 0: la misma conversación da la misma etiqueta.

**La IA solo lee y etiqueta: no responde ni manda mensajes.** Quien habla con el cliente es el bot. El
etiquetado solo necesita la clave de la IA guardada en Avanzado → Asistente IA; **no** hace falta activar el
asistente (activarlo es lo que hace que el bot conteste con IA, y es otra decisión). El módulo de etiquetado no
tiene acceso al envío de mensajes. En «Uso de la IA» el etiquetado se cuenta aparte (`etiquetas`).

El **catálogo** es del negocio: en Chats → ⋮ → «Catálogo de etiquetas…» (solo un administrador) se editan los
códigos, los nombres y la descripción que lee la IA de cada una. `otro` está siempre. Mientras el negocio no
guarde uno, vale el de fábrica (17 etiquetas, en `src/archive/clasificar.ts`; `sin_novedad` es el flujo feliz: el
cliente manda una ubicación, agradece, avisa que ya pagó o que ya recibió, y no pide nada más (decir que estará
para recibir es `confirmar_recepcion`); `otro` queda para lo que no tiene que ver con la entrega). Tras cambiar
el catálogo, ⋮ → «Volver a etiquetar todo» relee también los chats que no cambiaron. Las conversaciones guardadas
(Guardados) usan el mismo catálogo.

Cada pulsación es un lote con su estado (`en_curso`, `completado`, `completado_con_errores` si alguno quedó sin
clasificar, `fallido`) y sus cifras, y lo que pasa en él queda en un registro (inicio y fin del lote, fallos de la
IA, cambios a mano). El texto de los mensajes no va al registro.

| Ruta (sesión del panel) | Para qué |
|---|---|
| `POST /admin/chat/etiquetar` | Empieza un lote; 202 |
| `GET /admin/chat/etiquetar` | El lote en marcha o el último, con el avance |
| `GET /admin/chat/etiquetar/lotes` | Los últimos lotes |
| `GET /admin/chat/etiquetar/lotes/{id}` | Un lote, su registro y cada chat con su estado en el lote (`pendiente`, `reutilizada`, `clasificada`, `error`) |
| `GET /admin/chat/etiquetar/lotes/{id}/chats/{telefono}` | La copia de los mensajes de ese chat que el lote le mandó a la IA |
| `GET /admin/chat/etiquetar/eventos` | El registro, filtrable por `loteId`, `nivel`, `fase` y `telefono` |
| `GET /admin/chat/conversations?etiqueta=…` | La bandeja filtrada: un código del catálogo, `sin_etiquetar` o `sin_clasificar` |
| `GET /admin/chat/etiquetas/conteo` | Cuántos chats de la bandeja hay con cada etiqueta |
| `POST /admin/chat/{contactId}/etiqueta` | `{ etiqueta: "codigo" }` la pone a mano hoy; `{ etiqueta: null }` la quita. 400 si no está en el catálogo o es un grupo |
| `GET /admin/chat/etiquetas/embudo?dia=hoy\|ayer\|AAAA-MM-DD` | El embudo del día: resumen (IA, a mano, sin etiquetar, sin clasificar), cuántos chats por etiqueta y la lista |
| `GET /admin/chat/etiquetas/catalogo` | El catálogo vigente (`propio: false` = el de fábrica) |
| `PUT /admin/chat/etiquetas/catalogo` | `{ items: [{ codigo, nombre, descripcion }] }`: guarda el del negocio (solo administrador); 400 si no vale |
| `DELETE /admin/chat/etiquetas/catalogo` | Vuelve al de fábrica (solo administrador) |
| `POST /admin/chat/etiquetas/evaluar` | «Probar la IA»: pasa el banco de conversaciones de prueba por la IA del negocio; 202 |
| `GET /admin/chat/etiquetas/evaluar` | La prueba en marcha o la última de este proceso, con el informe |
| `POST /admin/chat/etiquetas/probar` | `{ texto }` (una línea por mensaje, `cliente:` / `negocio:`): qué etiqueta le pondría la IA. No guarda nada |

En la pantalla, el aviso del lote muestra el avance y «Ver chats del lote» abre la lista con el estado de cada
chat. Encima de la lista, el filtro de etiquetas (con cuántos chats tiene cada una, más «Sin etiquetar» y «Sin
clasificar») filtra toda la bandeja.

### Probar la IA

Chats → ⋮ → «Probar la IA…» (también desde el catálogo). Mide, antes de fiarse de ella, si la IA del negocio pone
bien las etiquetas, con su catálogo y el mismo clasificador que el botón. No toca ningún chat ni cambia ninguna nota.

- **Prueba completa**: 50 conversaciones típicas del reparto con la etiqueta que les toca (`src/archive/evaluacion.ts`):
  todas las etiquetas, chats donde todo va bien que suenan a otra cosa («ya pagué por Yape»), temas ajenos a la
  entrega (los únicos que van a `otro`), peticiones resueltas seguidas de otra pendiente y mensajes que intentan
  manipular a la IA. El informe dice el % de aciertos, cuántas veces puso `otro` de más o de menos, los aciertos
  por etiqueta y cada fallo con su conversación. Los casos cuya etiqueta no está en el catálogo se saltan.
- **Probar una conversación**: se escribe o pega una conversación y dice qué etiqueta le pondría.

Con ese banco se afinaron las instrucciones del clasificador (28/10): con un modelo capaz (Claude Sonnet) acierta
50 de 50 y usa `otro` solo cuando corresponde; con uno pequeño (Claude Haiku) ronda el 93 %. Si un negocio ve
menos del 90 %, lo primero es un modelo más capaz en Asistente IA y luego mejorar la descripción de las etiquetas
que fallan.

### Asistente IA y Entrenamiento IA: por ahora la IA solo etiqueta

Por ahora la IA hace una sola cosa: lee los chats y les pone su nota. No le contesta a nadie (quien habla con el
cliente es el bot). Las dos pantallas de la IA están hechas para eso:

- **Asistente IA** (`/panel#ia`): arriba, solo lo que usa el etiquetado (proveedor, servicio, modelo, razonamiento y
  clave) y la tarjeta «Notas de los chats»: si puede etiquetar y con qué modelo, el último lote, cuántas llamadas
  gastó el etiquetado (hoy y en 30 días), la nota de la última «Probar la IA» (avisa si se probó con otro modelo) y
  cuántos ejemplos le enseñó el equipo, con enlaces a Probar la IA, Enseñarle a etiquetar, el catálogo y el Embudo.
  Lo de contestar a los clientes (activarla, nombre, ficha de productos, instrucciones, derivar) queda plegado en
  «Respuestas al cliente (en pausa)», guardado para cuando vuelva a contestar.
- La señal de la IA arriba de todo dice «IA apagada» solo si falta la clave: con clave, la IA trabaja (etiqueta)
  aunque no conteste.
- **Entrenamiento IA** (`/entrenamiento`): arriba, «Enséñale a etiquetar los chats».
  - *Correcciones de tu equipo*: los chats donde una persona cambió la etiqueta que puso la IA (evento
    `correccion_ia`), con la conversación que leyó la IA (mientras dure la copia de 72 h) y «Usar como ejemplo».
  - *Lo que ya sabe*: los ejemplos del negocio (como mucho 15), con «Quitar».
  - *Enséñale un caso*: una conversación escrita (`cliente:` / `negocio:` por línea) y su etiqueta.
  Los ejemplos van en las instrucciones del clasificador cada vez que etiqueta (y en «Probar la IA», para medir si
  ayudan). Teléfonos, DNI y correos se tapan al guardarlos. Se guardan en `settings` (`etiquetas.ejemplos`).
  Las lecciones para responder quedan plegadas en «Lecciones para responder (en pausa)».

| Ruta (sesión del panel) | Para qué |
|---|---|
| `GET /admin/chat/etiquetas/ejemplos` | Los ejemplos del negocio, con el tope |
| `POST /admin/chat/etiquetas/ejemplos` | `{ texto, etiqueta, fuente? }`: enseña uno (400 si la etiqueta no está, si no hay mensaje del cliente o si ya hay 15) |
| `DELETE /admin/chat/etiquetas/ejemplos/{id}` | Lo quita |
| `GET /admin/chat/etiquetas/correcciones` | Las correcciones del equipo que aún no son ejemplo |

### Etiquetar a mano

En la cabecera de un chat, la etiqueta es un botón (o «+ Etiqueta» si no tiene): abre el catálogo para ponerla o
cambiarla, o «Quitar la etiqueta». También desde Pedidos GSG → Embudo de chats, con «Etiquetar ▾» en cada fila.
Solo vale para el día de hoy y no le escribe nada al cliente.

- Queda con `origen: manual` (en la pantalla, con ✎). **La IA no la pisa**: ningún lote la vuelve a leer, ni
  «Volver a etiquetar todo». GSG la ve al momento en el historial.
- Quitarla deja el chat «sin etiquetar» (en el historial, `nota: null`): el siguiente lote lo vuelve a leer con la IA.
- Cada cambio queda en el registro (`etiqueta_manual`, `etiqueta_quitada`) con quién lo hizo. Si cambia una que
  puso la IA, queda además `correccion_ia` (antes>ahora), para enseñarle a la IA con esos casos.

### Embudo de chats (Pedidos GSG)

Una pestaña de Pedidos GSG (`/embudo-chats`). Hoy o ayer: arriba, cuántos chats hubo, cuántos etiquetó la IA y
cuántos una persona, los que faltan por etiquetar y los que la IA no pudo clasificar. En medio, una barra por
etiqueta partida en «puesta por la IA» y «puesta a mano»; al pulsarla, la lista de abajo se queda con esos chats.
Abajo, cada chat con su etiqueta y quién la puso, con «Etiquetar ▾» (solo hoy) y «Abrir chat».

## Cambiar la ubicación (regla del dueño, 28/10)

El cliente puede cambiar su ubicación **hasta 2 veces al día** (ajuste `cambiosUbicacionMax`), antes de la hora
límite (`cambioUbicacionHasta`, 1:00 PM por defecto). Lo atiende el bot, también con el bot callado de «Solo lo de
GSG»:

1. Debajo de «Ubicación registrada» va: *📍 Si desea cambiar su ubicación, solo diga: cambiar ubicación (hasta la
   1:00 PM).*
2. «cambiar ubicación» (o «me equivoqué de dirección», «te mando otra»…) → *Por favor, comparta su nueva ubicación
   📍*, con el botón de ubicación. **Mientras, se queda la que tenía**: el pedido no pasa a «Necesitan a alguien».
3. La nueva → *✅ Su nueva ubicación se registró correctamente… 📍 Si quiere volver a cambiar su ubicación, solo
   diga: cambiar ubicación. Le queda 1 cambio más.* A GSG le llega la nueva con `cambioUbicacion: true`, `cambios`
   y `anterior`. Mandar otro pin sin decir nada también cuenta como cambio, si le quedan.
4. Al tercero → *Ya cambió su ubicación 2 veces, que es el máximo…* con el contacto de soporte; se queda la última
   y GSG recibe la incidencia `cambio_ubicacion`.
5. Después de la hora límite, como siempre: se le da el número del motorizado y GSG recibe la incidencia.

En el sistema: la marca «Cambió su ubicación (hora)» en Hoy y Números del día; en el detalle del pedido,
**todas las ubicaciones guardadas** (la primera y cada cambio, con su hora y su mapa, y la que vale marcada); y la
nota del chat `cambiar_ubicacion` (origen `reglas`), que GSG ve en el historial. Los textos se editan en Pedidos
GSG → Horarios de entrega y textos de entrega (`invitarCambioUbicacion`, `invitarOtroCambioUbicacion`,
`cambioUbicacionAntes`, `ubicacionCambiada`, `cambiosUbicacionAgotados`).

## El primer mensaje al cliente

En Automatización GSG → Ajustes de chat → «Primer mensaje que recibe el cliente» se ve y se edita el texto real
(`textos.solicitudUbicacion`), con la vista previa de un pedido de ejemplo. El de fábrica termina en *Por favor,
¿podrías compartir tu ubicación por WhatsApp para que el motorizado pueda armar su ruta? ¡Gracias!* Si se guarda
igual al de fábrica, se guarda vacío (y el de fábrica sigue avisando cuando la dirección no trae número de puerta).
La plantilla de Meta para varios pedidos (`templates/catalog.ts`) no se cambió: cambiarla exige volver a aprobarla.

## La ubicación por enlace de mapa (28/10)

Si el cliente manda un enlace (`https://maps.app.goo.gl/…`, Google Maps, Waze, Apple Maps) en lugar del pin,
GSGchat saca las coordenadas del enlace con el mismo algoritmo que el admin de GSG (`gmaps_coords.php`), sin API de
Google ni clave, y las registra y las manda a GSG igual que un pin (`send-location`).

- **Orden por precisión** (`src/geo/parsers.ts`): primero el destino escrito (`?destination=`, `?daddr=`), luego el
  pin del lugar (`!3d!4d`, el último), `?query=`, `?q=`, `?ll=`, `?coordinate=`, `?to=ll.`, `?center=`, `geo:`, el
  `/lat,lng` de `/maps/dir/` o `/maps/search/` y, como último recurso, el centro de la cámara (`@`). Se prueban
  todas las coincidencias de cada patrón, sobre la URL tal cual y decodificada (`%2C`, `,+`). Como en la versión
  Node de GSG (`mapsLink.js`, 13/11): en `/maps/dir/` solo cuenta el **último tramo** (el destino), y solo si la
  ruta tiene origen y destino; con un tramo solo, o con el destino escrito como dirección, no se toma el origen.
- **Lugares de Google sin coordenadas** (`place_id`, 13/11): si el enlace solo trae el lugar (`query_place_id=`,
  `destination_place_id=`, `place_id=`, `place_id:XXXX` dentro de `q`/`query`/`destination`/`daddr`, o `!1sChIJ…`
  en el `data=`), se le pregunta a Google dónde está (Geocoding API con `place_id`, con la clave
  `GOOGLE_MAPS_API_KEY` y con «Buscar la dirección en el mapa» encendido) y se valida como cualquier otro punto. Le
  gana al centro de la cámara (`@`), nunca a un pin de verdad. Sin clave de Google no se puede: se pide el pin.
- **Lugares compartidos por su nombre** (iPhone, 13/11): `maps.app.goo.gl/…` lleva a
  `?q=Bodega Heidi & Adrian, MZ D1 Lt 15 COOP, San Martín de Porres&ftid=0x…:0x…`, sin coordenadas ni `place_id`,
  y la página de Google solo trae el centro por defecto del mapa (no el lugar). Si el enlace trae `ftid` (la marca
  de que es un lugar concreto), se busca ese nombre en Google: con la clave, si la tienda la tiene (Places API, Find
  Place, mismo interruptor; vale solo si Google encuentra **un** lugar), y si no, **sin clave**, con la búsqueda que
  hace por dentro la web de Google Maps (`/search?tbm=map`, `src/geo/lugar-sin-clave.ts`). Sin clave solo se acepta
  el punto que viene pegado al **mismo `ftid`** del enlace (ese negocio, no otro de la búsqueda); no es una API
  oficial, así que si Google cambia el formato, pide captcha o no hay red, no se adivina y se pide el pin. Cada
  lugar se pregunta una vez al día. Va antes que la dirección. Probado con el enlace real del 13/11:
  `maps.app.goo.gl/yTDuALE63dyWjyHw9` → Bodega Heidi & Adrian, -12.015631, -77.0805262.
- **Dirección escrita en el enlace**: se lee de `?destination=`, `?daddr=`, `?query=` o `?q=` (en ese orden) y solo
  vale con número de puerta.
- **Solo Perú** (`PERU_BBOX`): un par que cae fuera (ids, zoom, Nueva York) se descarta y se prueba el siguiente.
- **Enlaces cortos** (`src/geo/resolve.ts`): se siguen los saltos a mano (hasta 15, 8 s cada uno, solo https y
  solo hosts de la lista de `src/util/net-guard.ts`). Si la URL final no trae coordenadas (consentimiento,
  «continuar a Maps»), se leen los enlaces de Maps que hay DENTRO de la página (cortada en 256 KB, con `\/`
  desescapado), uno por uno; nunca el HTML entero, y nunca la imagen del mapa (`staticmap`), que es el centro de
  la vista y no el lugar.
- **Cuando no sale** (un lugar compartido como dirección, sin coordenadas, como el de Av. Jorge Chávez 865) o el
  mensaje trae **dos enlaces distintos**, no se adivina: el bot le pide el pin con el botón de ubicación, en la
  misma conversación y también con el bot callado (textos `enlaceSinUbicacion` y `variosEnlaces`). Queda anotado
  en el pedido.
- Un mismo mensaje de WhatsApp no se procesa dos veces (por su `wamid`): un reintento no manda dos ubicaciones.

Lo que hay que hacer en la base al desplegarlo: `docs/MIGRACIONES-ETIQUETAS.md`.

## Webhook de estados de rutas (12/11)

El sistema de rutas de GSG avisa a GSGchat cuando una ruta cambia de estado. Se configura y se ve en
**Nuestra API → Webhook de rutas** (dirección, secreto, prueba, rutas con chats cerrados y bitácora).

> **Ojo (Luis, 11/12):** este envío nunca se construyó del lado de GSG. Hasta que GSG lo construya, ningún chat se
> cierra por `INACTIVO`. GSG lo construye completo: los cuatro estados de abajo más `EN_DESPACHO` y
> `SALIDA_ANULADA` (ver «EN_DESPACHO: el aviso con los datos del motorizado»).

**Los estados (acordado con GSG, 12/11).** Los cuatro de siempre:

| Estado | Qué hace con el chat |
|---|---|
| `INACTIVO` | Lo **cierra**: no sale ningún mensaje a ese cliente, ni automático ni escrito a mano (Chats o la API 4), y no se gasta en un pedido que ya no va. |
| `RECHAZADO` | **No lo cierra**: sigue la regla de las 24 horas, como cualquier chat. |
| `ENTREGADO` | **No lo cierra**: regla de las 24 horas. |
| `CANCELADO` | **No lo cierra**: regla de las 24 horas. |
| Cualquier otro (p. ej. `EN RUTA`) | Un operador corrigió una ruta que estaba en uno de los cuatro: quiere decir **«la ruta volvió a estar activa»**. Si el chat estaba cerrado, se **abre solo** y lo que estaba esperando (el pedido de ubicación, un recordatorio) sigue. |

- Da igual mayúsculas, tildes o `_` (`Inactivo`, `inactiva`, `EN_RUTA`).
- Si una ruta pasa de `INACTIVO` a `RECHAZADO`, `ENTREGADO` o `CANCELADO`, deja de cerrar el chat (ninguno de los
  tres lo bloquea), pero no despierta lo automático: el pedido ya terminó.
- Sin el aviso de «volvió a estar activa», un chat cerrado por `INACTIVO` se quedaría cerrado aunque el pedido siga.

```http
POST https://<gsgchat>/tienda/<tienda>/api/v1/rutas/estado
x-webhook-secret: whr_…
Content-Type: application/json

{ "ruta": "GSG123456", "estado": "INACTIVO", "fecha": "2026-11-12T15:30:00-05:00" }
```

| Campo | Obligatorio | Qué es |
|---|---|---|
| `ruta` | Sí | El código de ruta: es el **tracking** del pedido, el mismo `tracking` de la API 1 (alias: `idRuta`, `codigoRuta`, `rutaId`). Es lo único que identifica la ruta. |
| `estado` | Sí | `INACTIVO` (cierra), `RECHAZADO`, `ENTREGADO` o `CANCELADO` (no cierran); cualquier otro = la ruta volvió a estar activa (abre). Ver la tabla de arriba. |
| `fecha` | No (recomendado) | Cuándo cambió (ISO 8601). Un aviso más viejo que el último aplicado a esa ruta se ignora. |

Se acepta un aviso o una lista (hasta 200).

| Respuesta | Cuándo |
|---|---|
| `202` | Recibido: se contesta al momento y se procesa detrás (GSG no espera ni reintenta por tiempo). `{ ok, recibidos, eventos, detalle }`. |
| `400 VALIDACION` | El aviso no se entiende; `detalles` dice el campo. |
| `401 SECRETO_INVALIDO` | Falta `x-webhook-secret` o no es el vigente. |
| `503 SIN_CONFIGURAR` | Todavía no se generó el secreto. |

Reglas:

- **Asociación ruta-chat:** el código de ruta es el tracking del pedido, y el pedido une su teléfono y su chat. El
  JSON de pedidos de la API 1 no cambia.
  Un pedido que llega con un tracking cuya ruta ya está inactiva entra con el chat cerrado.
- **Un chat lo pueden cerrar varias rutas:** se abre cuando ya no lo cierra ninguna.
- **Seguridad:** el secreto lo genera GSGchat (se ve una sola vez; se guarda solo su huella). Generar otro invalida el anterior.
- **Control de costos:** el bloqueo está en el emisor (`src/outbound/sender.ts`), antes de cualquier envío. El envío
  queda frenado con el código `ruta_inactiva` (en los intentos de envío, no como mensaje del chat). La API 4
  contesta que no salió y por qué. El reparto lo trata como espera: no gasta intentos ni marca incidencia.
- **Dónde se ve:** el chat del cliente dice que está cerrado y por qué, «Ver qué pasó con este pedido» lo avisa,
  la bitácora del pedido anota cada cierre y apertura, y Nuestra API permite reactivar una ruta a mano.

Código: `src/rutas-gsg/` (servicio, rutas y repo) y `db/migrations/021_webhook_rutas.sql`.

## Segundo número del cliente (12/11)

Si el número del cliente (`telefono`) no es accesible, GSGchat le escribe al segundo número del pedido
(`telefono2`). Si ninguno es accesible, a GSG le llega el error **`numero_inaccesible`**.

| Cuándo se nota | Con `telefono2` válido | Sin `telefono2` válido |
|---|---|---|
| Al recibir: el `telefono` no es un número válido (corto, largo, fijo…) | El pedido se guarda con el `telefono2` y se le escribe ahí. | Si `telefono2` viene pero tampoco es válido: se descarta con `numero_inaccesible`. Sin `telefono2`: el error de siempre (`numero_corto`, `numero_fijo`…). |
| Al escribir: el número no tiene WhatsApp (o WhatsApp lo rechaza después, 131026) | El pedido pasa al `telefono2` y se le escribe ahí. No se marca incidencia ni se reporta el primero. | Si el pedido ya estaba en su segundo número o el `telefono2` no sirve: `numero_inaccesible`. Sin `telefono2`: `sin_whatsapp`, como siempre. |

- `numero_inaccesible` llega por los mismos caminos que los demás problemas de número: la bandeja
  `GET /api/v1/reportados` y la ruta de problemas de Conexión con GSG (motivo `TELEFONO_MAL`), con el detalle de cada
  número («ni el número principal (…: no tiene WhatsApp) ni el segundo número (…) son accesibles»).
- El cambio queda en la bitácora del pedido: «El número principal … no es accesible (…): se le escribe al segundo número …».
- El segundo número se prueba una sola vez por pedido.

Código: `segundoNumeroDe` en `src/entregas/servicio.ts`, la recepción en `src/api/v1/entregas-gsg.ts` y el rechazo
posterior en `src/rutas/no-llego.ts`.

## Aviso al cliente cuando GSG cambia datos del pedido (12/11)

Si GSG cambia datos de un pedido (`PATCH /api/v1/entregas/{referencia}` o volviendo a mandarlo por la API 1), al
cliente le llega un texto: «le informamos un cambio en su pedido GSG-E-1: se ha cambiado su llanta Pirelli por llanta
Michelin…».

- Solo dentro de la **ventana de 24 h**: el cliente tiene que haber escrito en las últimas 24 horas. Fuera de ella no
  se le escribe y queda anotado por qué.
- Como mucho **2 avisos por pedido**.
- Solo lo que le importa al cliente: producto, detalle, monto, método de pago, dirección, distrito y horario.
- La respuesta del `PATCH` trae `avisoCliente: { enviado, cambios, motivo }`, y la de la API 1, `avisosCambio`.

Código: `src/entregas/aviso-cambio.ts`.

## Filtro de mensajes de GSG y aviso del motorizado (10/12)

GSG ya no le escribe al cliente. GSG manda **datos** y GSGchat es el único que redacta y envía los mensajes por
WhatsApp. Así el motorizado no escribe: solo hace falta que GSG nos dé sus datos cuando el pedido sale.

### El filtro

Es un ajuste de Pedidos GSG, `filtroMensajesGsg`, que viene **encendido** de fábrica. Encendido:

Lo que GSG manda **para el cliente** no se pierde ni sale solo: se queda en la bandeja **Mensajes de GSG**
(menú Operación → Mensajes de GSG, `/mensajes-gsg`) y una persona de GSGchat lo revisa, lo corrige si hace falta y
pulsa «Enviar al cliente» (sale firmado por ella, no por GSG), o lo descarta (11/12).

| Puerta | Qué pasa |
|---|---|
| API 4: `POST /api/v1/chat` y `POST /api/v1/send-message` | 202 `{ ok: true, estado: "retenido", retenidoId, duplicado: false }`. Queda en la bandeja, no sale. |
| `POST /api/v1/mensajes` con la clave de GSG (la que tiene `entregas:gestionar`) | Texto o archivo: 202 `retenido`, igual. Plantilla o ubicación: 403 `MENSAJES_GSG_FILTRADOS`. Las demás claves (Stoky, scripts) siguen igual. |
| «proceder cambio de ubicación» por la API 4 | No es un mensaje al cliente: sigue funcionando como siempre. |
| La IA operadora con la clave de GSG | Entra por las mismas rutas con la misma identidad: queda en la bandeja igual. |
| Cualquier envío con emisor «gsg» (la última puerta, el emisor) | No sale: `filtro_gsg`. Es la red por si una puerta nueva se saltara la bandeja. |

- Un reintento de GSG con el mismo `idExterno` (o la misma `Idempotency-Key` en `/api/v1/mensajes`) no se apunta dos
  veces: responde 200 con `duplicado: true` y `estado` (`retenido`, `enviado` o `descartado`).
- Un archivo (`media` por URL o base64) se baja al llegar y se guarda: el enlace de GSG puede caducar antes de que
  alguien lo envíe.
- El paquete de permisos de GSG ya no trae `mensajes:enviar`, y «Poner al día» no se lo vuelve a dar. Con el filtro
  encendido no hace falta: `entregas:gestionar` basta para **dejar** un mensaje en la bandeja (permiso alterno de la
  ruta). Con el filtro apagado vuelve a hacer falta `mensajes:enviar`.
- Cada mensaje apartado se anota en la actividad (`gsg.mensajeRetenido`, como mucho uno por minuto y ruta, sin datos
  del cliente); enviarlo o descartarlo también (`gsg.mensajeRetenidoEnviado`, `gsg.mensajeRetenidoDescartado`).
- `GET /admin/gsg/filtro-mensajes` dice si está encendido, cuántos llegaron, el último y cuántos esperan
  (`pendientes`). La campana y el globo del menú avisan mientras haya alguno por enviar.
- La bandeja: `GET /admin/gsg/mensajes-retenidos?estado=pendiente|enviado|descartado`,
  `POST /admin/gsg/mensajes-retenidos/:id/enviar` (`{ texto }` opcional, el corregido) y `…/:id/descartar`. Dos
  personas que pulsan «Enviar» a la vez no lo mandan dos veces (409). Si no sale, vuelve a «por enviar» con el motivo.
- Tabla `mensajes_gsg_retenidos` (migración 022). Pedir borrar los datos de un cliente también borra los suyos.
- Todo lo demás de GSG sigue igual: la API 1 y la 2, el historial (API 3), el webhook de rutas y lo que GSGchat le
  reporta a GSG.
- **Vuelta atrás:** apagar el ajuste (solo un administrador; queda en la actividad como cualquier cambio de ajustes).
  La API 4 vuelve a funcionar como antes. A la clave hay que volver a darle `mensajes:enviar` a mano. Lo que ya
  estaba en la bandeja se queda ahí hasta que alguien lo envíe o lo descarte.
- Pausar la suscripción de webhooks que GSG usaba para seguir los mensajes (`mensaje.estado`) es una acción del panel
  (Webhooks), no de código.

### EN_DESPACHO: el aviso con los datos del motorizado

Cuando despacho de GSG da salida al pedido, GSG manda por el webhook de rutas el estado `EN_DESPACHO` con el motorizado:

```json
{ "ruta": "GSG-E-231471", "estado": "EN_DESPACHO", "fecha": "2026-12-10T15:30:00-05:00",
  "motorizado": { "nombre": "Kevin", "telefono": "999999999" } }
```

Y GSGchat le escribe al cliente (texto editable `avisoMotorizado` en Pedidos GSG → Textos):

> ¡Hola Ana! Tu pedido GSG-E-231471 ya lo tiene el motorizado. Te dejo sus datos: Kevin, número de contacto: +51 999 999 999. Llega hoy de 2 de la tarde a 6 de la noche.

(El horario es el que GSG mandó en el pedido; sin él, el general de Pedidos GSG.)

- Solo con `EN_DESPACHO`: GSG solo da datos de los pedidos que están en despacho. Con `EN_DESPACHO` el motorizado es
  **obligatorio** (400 si falta o no es válido). Con otro estado, si viene, se ignora.
- Validación (el nombre va tal cual en un WhatsApp): nombre de 1 a 60 caracteres, una línea, sin enlaces ni símbolos;
  celular de 9 dígitos que empieza en 9 (se acepta con 51 o +51). También se aceptan `motorizadoNombre` y
  `telefonoMotorizado` sueltos.
- El motorizado se guarda en el pedido (`datosEnvio.motorizadoNombre` y `telefonoMotorizado`): lo usan el cierre,
  UBI REGISTRADA y el «cambio de ubicación» tarde.
- **Una vez por pedido.** El mismo motorizado otra vez no se repite; si GSG cambia de motorizado sale un aviso
  corregido; como mucho **2** por pedido.
- Dentro de la **ventana de 24 h** sale como texto. Fuera, solo con la plantilla de Meta `aviso_motorizado` aprobada
  (`{{1}}` nombre, `{{2}}` pedido, `{{3}}` motorizado, `{{4}}` su número); sin ella no se le escribe y queda anotado por qué.
- Solo sale si el cliente ya **registró su ubicación** (paso 11 del flujo). Si todavía no, no se le escribe y queda
  anotado; el motorizado sí se guarda y el siguiente `EN_DESPACHO` de GSG le avisa.
- No sale si el número del motorizado es el del cliente, si el pedido ya terminó o si la ruta está inactiva.
- Sale aunque el cliente ya recibió UBI REGISTRADA: el silencio después de UBI REGISTRADA es para lo automático.
- Cada intento queda en la bitácora del pedido (salga o no, con el motivo) y el resumen en la del webhook de rutas.
- En GSG, `EN_DESPACHO` es la confirmación del **«Check salida»** (despacho registra la salida hacia el motorizado),
  no un estado de su tracking. `EN RUTA` lo marca el motorizado más tarde y no se usa para avisar (Luis, 11/12).

**`SALIDA_ANULADA` (Luis, 11/12).** Si despacho anula el «Check salida», GSG manda
`{ "ruta": "<tracking>", "estado": "SALIDA_ANULADA", "fecha": "<hora real>" }`, sin motorizado:

- Se quita el motorizado del pedido y queda anotado en su bitácora. **Al cliente no se le escribe.**
- La siguiente `EN_DESPACHO` le vuelve a avisar, aunque sea el mismo motorizado: los avisos se cuentan desde la última
  anulación. Para que un ir y venir no le llene el chat, como mucho **4** avisos en todo el pedido.
- No cierra el chat (es un estado «activa»). Una anulación con `fecha` más vieja que la última salida se ignora.

**Listas del «Check salida».** GSG confirma hasta 100 rutas de una vez y las manda en una llamada
(`[...]` o `{ "avisos": [...] }`, hasta 200). No es todo o nada: lo que se lee se procesa y lo mal escrito vuelve en
`rechazados` con su índice, su ruta, el campo y el motivo (`avisos[3].motorizado.telefono`). Esos no se reintentan:
se corrigen y se mandan de nuevo. Solo si no se lee ninguno, la llamada es un 400.

**Qué reintentar.** `202` no (tampoco con un tracking que GSGchat no conoce: queda anotado como «sin pedidos»);
`400`, `401` y `503` no (hay que corregir algo); otro `5xx` o un error de red, sí, con espera creciente. Reintentar
es seguro: el mismo aviso otra vez no le repite el mensaje al cliente. Los avisos de una misma ruta se procesan de
uno en uno, en el orden de llegada (también si la ruta viene repetida en una lista).

Código: `src/api/v1/filtro-mensajes-gsg.ts` (el filtro y la bandeja), `src/db/mensajes-gsg-retenidos.ts`,
`src/web/mensajes-gsg-page.ts`, `src/entregas/regla-gsg.ts` (el emisor), `src/entregas/aviso-motorizado.ts`
y `leerMotorizado` en `src/rutas-gsg/servicio.ts`. Pruebas: `tests/filtro-mensajes-gsg.test.ts`.

## Dónde está cada cosa

Para no contar lo mismo en varios sitios:

| Qué | Dónde |
|---|---|
| El contrato: rutas, campos, códigos de error, ejemplos | `src/api/v1/openapi.ts`, servido en `/api/v1/openapi.json` |
| Llamadas listas para importar, con ejemplos de éxito y de error | `docs/postman/` (colección y entorno; se generan con `npx tsx scripts/generar-postman.ts`) |
| Cómo se usa, paso a paso, para quien opera | El Manual del panel (`/manual`): Nuestra API, API 1, API 2, Postman y Conexión con GSG |
| Los conceptos de la conexión y la cola de reportes | Este documento |

La colección sale de los mismos ejemplos que enseñan Nuestra API y el Manual. `tests/postman-coleccion.test.ts`
comprueba que cada llamada existe en el OpenAPI, que sus ejemplos usan sus códigos y campos, que el archivo de
`docs/postman/` está al día y que, lanzadas en orden contra el servidor, responden lo que dicen sus ejemplos.
La API Key no va en la colección: es la variable secreta `apiKey` del entorno, vacía.
