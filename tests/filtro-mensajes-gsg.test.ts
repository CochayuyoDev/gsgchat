/**
 * Filtro de mensajes de GSG y aviso del motorizado (pedido del dueño, 10/12).
 *
 * Las preguntas de la operacion:
 *  - ¿GSG ya no puede escribirle al cliente por ninguna puerta (API 4, envio
 *    general con su clave, emisor «gsg»)? ¿Stoky y las demas claves siguen?
 *  - ¿Apagando el ajuste vuelve todo como antes?
 *  - Con EN_DESPACHO y el motorizado, ¿GSGchat le escribe al cliente una vez,
 *    corrige si cambia el motorizado (maximo 2) y no repite?
 *  - ¿Valida lo que va tal cual en un WhatsApp? ¿Respeta la ventana de 24 h?
 */
import { describe, expect, it, vi } from 'vitest';
import { crearEscenarioEntregas, OBLIGATORIOS_GSG, type EscenarioEntregas } from './escenario-entregas.js';
import { crearClaveDePrueba, CLAVE_API_PRUEBA } from './fakes.js';
import { crearServicioRutasGsg, ESPERA_MAXIMA_COLA_MS, huellaSecreto, leerAvisos } from '../src/rutas-gsg/servicio.js';
import { PERMISOS_GSG } from '../src/auth/permisos.js';
import { conReglaGsg, type PuertaReglaGsg } from '../src/entregas/regla-gsg.js';
import { esMensajeDeGsg } from '../src/api/v1/filtro-mensajes-gsg.js';
import { PLANTILLA_AVISO_MOTORIZADO } from '../src/entregas/aviso-motorizado.js';
import type { Sender } from '../src/outbound/sender.js';
import { mensajesGsgPage } from '../src/web/mensajes-gsg-page.js';
import { MENU_GSG } from '../src/web/shell.js';

const SECRETO = 'whr_secreto-de-prueba-123456';
const tel = '987601777';
const pedido = (extra: Record<string, unknown> = {}) => ({ ...OBLIGATORIOS_GSG, tracking: 'D-100', cliente: 'Ana Pérez', telefono: tel, ...extra });

const llamar = (e: EscenarioEntregas, url: string, clave: string, payload: Record<string, unknown>) =>
  e.app.inject({ method: 'POST', url, headers: { 'x-api-key': clave }, payload });

async function conSecreto(e: EscenarioEntregas) {
  await e.repos.rutasGsg.guardarSecreto(huellaSecreto(SECRETO), SECRETO.slice(-4), e.ahora());
}
const avisar = (e: EscenarioEntregas, cuerpo: Record<string, unknown>) =>
  e.app.inject({ method: 'POST', url: '/api/v1/rutas/estado', headers: { 'x-webhook-secret': SECRETO }, payload: cuerpo });
async function procesado(e: EscenarioEntregas) {
  for (let i = 0; i < 200; i++) {
    if (e.repos.rutasGsg._eventos.length && e.repos.rutasGsg._eventos.every((x) => x.resultado !== 'recibido')) return e.repos.rutasGsg._eventos.at(-1)!;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error('el aviso no se proceso');
}
/** GSG da salida al pedido con ese motorizado. */
async function despacho(e: EscenarioEntregas, motorizado: Record<string, unknown> | string, extra: Record<string, unknown> = {}) {
  e.avanzar(1);
  const r = await avisar(e, { ruta: 'D-100', estado: 'EN_DESPACHO', fecha: e.ahora().toISOString(), motorizado, ...extra });
  expect(r.statusCode).toBe(202);
  return procesado(e);
}
/** El cliente escribio hace poco: esta dentro de la ventana de 24 h. */
async function enVentana(e: EscenarioEntregas) {
  const p = (await e.repos.entregas.porTracking('D-100'))!;
  await e.repos.contacts.upsertFromInbound(p.phone!);
  await e.repos.contacts.touchInbound(p.phone!, e.ahora());
}
/** El cliente ya registró su ubicación: sin ella no sale el aviso del motorizado (paso 11 del flujo). */
async function conUbicacion(e: EscenarioEntregas, tracking = 'D-100') {
  const p = (await e.repos.entregas.porTracking(tracking))!;
  await e.repos.entregas.actualizar(p.id, { ubicacionEstado: 'recibida', lat: -12.0464, lng: -77.0428, ubicacionAt: e.ahora() });
}
const avisosMotorizado = (e: EscenarioEntregas) => e.textosA(tel).filter((t) => /ya lo tiene el motorizado/.test(t));

describe('filtro de mensajes de GSG: la entrada', () => {
  it('encendido de fábrica: la API 4 no le escribe al cliente, el mensaje queda en la bandeja', async () => {
    const e = await crearEscenarioEntregas();
    try {
      expect(e.entregas.ajustes().filtroMensajesGsg).toBe(true);
      await e.api.post('/api/v1/entregas', pedido());
      // La clave de GSG de hoy, sin `mensajes:enviar`: basta para dejar el mensaje en la bandeja.
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const enviados = [
        ['/api/v1/chat', { tracking: 'D-100', texto: 'Hola, soy tu motorizado', idExterno: 'f-1', usuario: { id: 7, nombre: 'Juan', rol: 'motorizado' } }],
        ['/api/v1/send-message', { chat_id: 'D-100', texto: 'Llego en 10 minutos', idExterno: 'f-2', usuario: { id: 8 } }],
      ] as const;
      for (const [url, cuerpo] of enviados) {
        const r = await llamar(e, url, gsg, cuerpo);
        expect(r.statusCode, url).toBe(202);
        expect(r.json()).toMatchObject({ ok: true, estado: 'retenido', duplicado: false });
        expect(r.json().retenidoId).toBeGreaterThan(0);
      }
      // Con la clave de todo, igual: la API 4 nunca le escribe directo al cliente.
      expect((await e.api.post('/api/v1/chat', { tracking: 'D-100', texto: 'x', idExterno: 'f-3', usuario: { id: 7 } })).status).toBe(202);
      expect(e.mensajesA(tel)).toHaveLength(0);

      const bandeja = await e.api.get<{ conteo: Record<string, number>; mensajes: Array<Record<string, unknown>> }>('/admin/gsg/mensajes-retenidos?estado=pendiente');
      expect(bandeja.body.conteo.pendiente).toBe(3);
      const primero = bandeja.body.mensajes.find((m) => m.texto === 'Hola, soy tu motorizado')!;
      expect(primero).toMatchObject({ tracking: 'D-100', ruta: '/api/v1/chat', autor: { id: '7', nombre: 'Juan', rol: 'motorizado' }, clave: 'GSG' });
      expect(String(primero.telefono)).toContain(tel);
      // Queda en la actividad (una vez por minuto y ruta), sin el numero del cliente, y en el contador.
      const act = await e.repos.actividad.listar({ limit: 20, offset: 0, accion: 'gsg.mensajeRetenido' });
      expect(act.items.length).toBe(2);
      expect(JSON.stringify(act.items)).not.toContain(tel);
      const estado = await e.api.get<{ activo: boolean; intentos: number; pendientes: number }>('/admin/gsg/filtro-mensajes');
      expect(estado.body).toMatchObject({ activo: true, intentos: 3, pendientes: 3 });
      // La campana avisa.
      const avisos = await e.api.get<{ avisos?: Array<{ tipo: string; n?: number; href?: string }> }>('/admin/avisos');
      expect(JSON.stringify(avisos.body)).toContain('/mensajes-gsg');
    } finally {
      await e.cerrar();
    }
  });

  it('un reintento de GSG no se apunta dos veces; un mismo idExterno de un mensaje que ya salió sigue siendo duplicado', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const cuerpo = { tracking: 'D-100', texto: 'Hola', idExterno: 'r-1', usuario: { id: 7 } };
      const a = await llamar(e, '/api/v1/chat', gsg, cuerpo);
      const b = await llamar(e, '/api/v1/chat', gsg, cuerpo);
      expect(a.statusCode).toBe(202);
      expect(b.statusCode).toBe(200);
      expect(b.json()).toMatchObject({ ok: true, estado: 'retenido', duplicado: true, retenidoId: a.json().retenidoId });
      expect((await e.repos.mensajesGsgRetenidos!.contar()).pendiente).toBe(1);
      // Una vez enviado por una persona, el reintento dice que ya salio.
      await e.api.post(`/admin/gsg/mensajes-retenidos/${a.json().retenidoId}/enviar`, {});
      const c = await llamar(e, '/api/v1/chat', gsg, cuerpo);
      expect(c.json()).toMatchObject({ estado: 'enviado', duplicado: true });
      expect(e.textosA(tel).filter((t) => t === 'Hola')).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });

  it('una persona lo envía (tal cual o corregido) y sale firmado por ella; o lo descarta y no sale', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const id = async (idExterno: string, texto: string) =>
        (await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', texto, idExterno, usuario: { id: 7, nombre: 'Juan', rol: 'motorizado' } })).json().retenidoId as number;
      const tal = await id('p-1', 'Estoy afuera de tu casa');
      const corregir = await id('p-2', 'llego en 5 min ok?');
      const descartar = await id('p-3', 'mensaje que no debe salir');

      const r1 = await e.api.post<{ ok: boolean; estado: string }>(`/admin/gsg/mensajes-retenidos/${tal}/enviar`, {});
      expect(r1.status).toBe(200);
      expect(r1.body).toMatchObject({ ok: true, estado: 'enviado' });
      const r2 = await e.api.post(`/admin/gsg/mensajes-retenidos/${corregir}/enviar`, { texto: 'Hola Ana, el motorizado llega en 5 minutos.' });
      expect(r2.status).toBe(200);
      const r3 = await e.api.post(`/admin/gsg/mensajes-retenidos/${descartar}/descartar`, {});
      expect(r3.status).toBe(200);

      const textos = e.textosA(tel);
      expect(textos).toContain('Estoy afuera de tu casa');
      expect(textos).toContain('Hola Ana, el motorizado llega en 5 minutos.');
      expect(textos).not.toContain('llego en 5 min ok?');
      expect(textos).not.toContain('mensaje que no debe salir');
      // Sale como persona de GSGchat, no como GSG (el emisor «gsg» no sale nunca con el filtro).
      const contacto = (await e.repos.contacts.getByPhone((await e.repos.entregas.porTracking('D-100'))!.phone))!;
      const hilo = await e.repos.messages.listMessages(contacto.id, 20);
      const salida = hilo.find((m) => m.body === 'Estoy afuera de tu casa')!;
      expect((salida.payload as Record<string, unknown>).origen).toBe('persona');
      expect((salida.payload as Record<string, unknown>).emisor).toBeUndefined();

      // Lo resuelto no se toca dos veces.
      expect((await e.api.post(`/admin/gsg/mensajes-retenidos/${tal}/enviar`, {})).status).toBe(409);
      expect((await e.api.post(`/admin/gsg/mensajes-retenidos/${descartar}/enviar`, {})).status).toBe(409);
      expect((await e.api.post(`/admin/gsg/mensajes-retenidos/${tal}/descartar`, {})).status).toBe(409);
      expect((await e.api.post('/admin/gsg/mensajes-retenidos/9999/enviar', {})).status).toBe(404);

      const vistos = await e.api.get<{ conteo: Record<string, number>; mensajes: Array<Record<string, unknown>> }>('/admin/gsg/mensajes-retenidos');
      expect(vistos.body.conteo).toMatchObject({ pendiente: 0, enviado: 2, descartado: 1 });
      expect(vistos.body.mensajes.find((m) => m.id === corregir)).toMatchObject({ estado: 'enviado', texto: 'llego en 5 min ok?', textoEnviado: 'Hola Ana, el motorizado llega en 5 minutos.' });
      expect(vistos.body.mensajes.find((m) => m.id === descartar)).toMatchObject({ estado: 'descartado' });
      // Y queda en la actividad quien lo hizo.
      expect((await e.repos.actividad.listar({ limit: 20, offset: 0, accion: 'gsg.mensajeRetenidoEnviado' })).items.length).toBe(2);
      expect((await e.repos.actividad.listar({ limit: 20, offset: 0, accion: 'gsg.mensajeRetenidoDescartado' })).items.length).toBe(1);
    } finally {
      await e.cerrar();
    }
  });

  it('un mensaje vacío no se envía; un envío que no sale vuelve a «por enviar» con el motivo', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const id = (await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', texto: 'Hola', idExterno: 'v-1', usuario: { id: 7 } })).json().retenidoId as number;
      expect((await e.api.post(`/admin/gsg/mensajes-retenidos/${id}/enviar`, { texto: '   ' })).status).toBe(400);
      // El cliente se dio de baja: el envio no sale y el mensaje sigue esperando, con el motivo.
      const phone = (await e.repos.entregas.porTracking('D-100'))!.phone;
      await e.repos.contacts.upsertFromInbound(phone);
      await e.repos.contacts.setOptOut(phone);
      const r = await e.api.post<{ error: string; estado: string }>(`/admin/gsg/mensajes-retenidos/${id}/enviar`, {});
      expect(r.status).toBeGreaterThanOrEqual(400);
      expect(r.body.estado).toBe('pendiente');
      const m = await e.repos.mensajesGsgRetenidos!.obtener(id);
      expect(m).toMatchObject({ estado: 'pendiente' });
      expect(m!.ultimoError).toBeTruthy();
      expect(e.textosA(tel)).not.toContain('Hola');
    } finally {
      await e.cerrar();
    }
  });

  it('un archivo de GSG se guarda al llegar y sale con su pie cuando una persona lo envía', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
      const r = await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', idExterno: 'm-1', usuario: { id: 7 }, media: { base64: png, tipo: 'imagen', caption: 'Foto de tu paquete' } });
      expect(r.statusCode).toBe(202);
      const id = r.json().retenidoId as number;
      const lista = await e.api.get<{ mensajes: Array<{ id: number; texto: string; archivo: { tipo: string; url: string } }> }>('/admin/gsg/mensajes-retenidos?estado=pendiente');
      const m = lista.body.mensajes.find((x) => x.id === id)!;
      expect(m).toMatchObject({ texto: 'Foto de tu paquete', archivo: { tipo: 'image' } });
      const archivo = await e.app.inject({ method: 'GET', url: m.archivo.url, headers: { 'x-api-key': CLAVE_API_PRUEBA } });
      expect(archivo.statusCode).toBe(200);
      expect(archivo.headers['content-type']).toContain('image/png');
      expect(e.wa.sent.filter((s) => String(s.to).endsWith(tel))).toHaveLength(0);
      expect((await e.api.post(`/admin/gsg/mensajes-retenidos/${id}/enviar`, {})).status).toBe(200);
      const salidas = e.wa.sent.filter((s) => String(s.to).endsWith(tel));
      expect(salidas).toHaveLength(1);
      expect(JSON.stringify(salidas[0])).toContain('Foto de tu paquete');
    } finally {
      await e.cerrar();
    }
  });

  it('«proceder cambio de ubicación» desde la API 4 sigue funcionando: no es un mensaje al cliente', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const r = await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', texto: 'proceder cambio de ubicación', idExterno: 'c-1', usuario: { id: 7, nombre: 'Juan' } });
      expect(r.json().estado).toBe('comando');
      expect((await e.repos.mensajesGsgRetenidos!.contar()).pendiente).toBe(0);
    } finally {
      await e.cerrar();
    }
  });

  it('sin el filtro, la clave de GSG sin mensajes:enviar no puede escribir', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      await e.entregas.guardarAjustes({ filtroMensajesGsg: false });
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const r = await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', texto: 'Hola', idExterno: 's-1', usuario: { id: 7 } });
      expect(r.statusCode).toBe(403);
      expect(r.json().codigo).toBe('SIN_PERMISO');
      expect((await llamar(e, '/api/v1/mensajes', gsg, { telefono: '51911000001', texto: 'hola' })).json().codigo).toBe('SIN_PERMISO');
      // Una clave que no es de GSG y no tiene ni uno ni otro permiso, tampoco con el filtro encendido.
      await e.entregas.guardarAjustes({ filtroMensajesGsg: true });
      const otra = await crearClaveDePrueba(e.repos, ['entregas:leer'], 'Otra');
      expect((await llamar(e, '/api/v1/chat', otra, { tracking: 'D-100', texto: 'Hola', idExterno: 's-2', usuario: { id: 7 } })).statusCode).toBe(403);
      expect(e.mensajesA(tel)).toHaveLength(0);
    } finally {
      await e.cerrar();
    }
  });

  it('POST /api/v1/mensajes: con la clave de GSG queda en la bandeja (texto) o se rechaza (plantilla); Stoky y la clave general siguen', async () => {
    const e = await crearEscenarioEntregas();
    try {
      const cuerpo = { telefono: '51911000001', texto: 'Tu pedido P-1024 ya salió' };
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG], 'GSG');
      const r = await e.app.inject({ method: 'POST', url: '/api/v1/mensajes', headers: { 'x-api-key': gsg, 'idempotency-key': 'k-1' }, payload: cuerpo });
      expect(r.statusCode).toBe(202);
      expect(r.json()).toMatchObject({ ok: true, estado: 'retenido' });
      const otra = await e.app.inject({ method: 'POST', url: '/api/v1/mensajes', headers: { 'x-api-key': gsg, 'idempotency-key': 'k-1' }, payload: cuerpo });
      expect(otra.json()).toMatchObject({ duplicado: true, retenidoId: r.json().retenidoId });
      const retenido = await e.repos.mensajesGsgRetenidos!.obtener(r.json().retenidoId);
      expect(retenido).toMatchObject({ phone: '51911000001', texto: 'Tu pedido P-1024 ya salió', ruta: '/api/v1/mensajes', tracking: null });
      expect(e.mensajesA('911000001')).toHaveLength(0);
      const plantilla = await llamar(e, '/api/v1/mensajes', gsg, { telefono: '51911000001', plantilla: { nombre: 'x' } });
      expect(plantilla.statusCode).toBe(403);
      expect(plantilla.json().codigo).toBe('MENSAJES_GSG_FILTRADOS');

      const stoky = await crearClaveDePrueba(e.repos, ['mensajes:enviar'], 'Stoky');
      const s = await llamar(e, '/api/v1/mensajes', stoky, { ...cuerpo, idempotencia: 'stoky-1' });
      expect(s.json().codigo).not.toBe('MENSAJES_GSG_FILTRADOS');
      expect(s.statusCode).toBeLessThan(300);
      const general = await e.api.post<{ codigo?: string }>('/api/v1/mensajes', { telefono: '51911000002', texto: 'hola' });
      expect(general.body.codigo).not.toBe('MENSAJES_GSG_FILTRADOS');
    } finally {
      await e.cerrar();
    }
  });

  it('apagado (la vuelta atrás) la API 4 vuelve a escribir', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await e.api.post('/api/v1/entregas', pedido());
      await e.entregas.guardarAjustes({ filtroMensajesGsg: false });
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG, 'mensajes:enviar'], 'GSG');
      const r = await llamar(e, '/api/v1/chat', gsg, { tracking: 'D-100', texto: 'Hola, soy tu motorizado', idExterno: 'f-9', usuario: { id: 7 } });
      expect(r.statusCode).toBe(200);
      expect(e.textosA(tel).some((t) => t.includes('soy tu motorizado'))).toBe(true);
    } finally {
      await e.cerrar();
    }
  });

  it('el paquete de GSG ya no trae mensajes:enviar; la ruta se mira como está declarada', () => {
    expect(PERMISOS_GSG as readonly string[]).not.toContain('mensajes:enviar');
    const gsg = { porToken: true, permisos: ['entregas:gestionar', 'mensajes:enviar'] };
    const stoky = { porToken: true, permisos: ['mensajes:enviar'] };
    expect(esMensajeDeGsg('POST', '/api/v1/chat', null)).toBe(true);
    expect(esMensajeDeGsg('POST', '/api/v1/mensajes', gsg)).toBe(true);
    expect(esMensajeDeGsg('POST', '/api/v1/mensajes', stoky)).toBe(false);
    expect(esMensajeDeGsg('GET', '/api/v1/chat', gsg)).toBe(false);
    // Una sesion del panel (no clave) en /api/v1/mensajes no es GSG.
    expect(esMensajeDeGsg('POST', '/api/v1/mensajes', { porToken: false, permisos: ['entregas:gestionar'] })).toBe(false);
  });
});

describe('filtro de mensajes de GSG: la pantalla', () => {
  it('Mensajes de GSG está en el menú y su página se dibuja con un script válido', () => {
    expect(MENU_GSG.some((i) => i.href === '/mensajes-gsg')).toBe(true);
    const html = mensajesGsgPage({ nombreNegocio: 'GSG' });
    expect(html).toContain('id="mg-lista"');
    expect(html).toContain('s-badge-mensajes-gsg');
    const scripts = [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]!);
    expect(scripts.length).toBeGreaterThan(0);
    for (const s of scripts) expect(() => new Function(s)).not.toThrow();
  });
});

describe('filtro de mensajes de GSG: el emisor', () => {
  const crear = (filtro: boolean | undefined) => {
    const send = vi.fn(async () => ({ ok: true as const, wamid: 'w', deliveryId: 1 }));
    const puerta: PuertaReglaGsg = {
      modoGsg: () => true, reglaGsgActiva: () => false, clienteEnSilencio: async () => false, esMotorizado: async () => false,
      ajustes: () => ({ filtroMensajesGsg: filtro }),
    };
    return { send, sender: conReglaGsg({ send } as unknown as Sender, { entregas: () => puerta }) };
  };
  const deGsg = { phone: '51987000111', kind: 'freeform' as const, category: 'UTILITY' as const, text: 'hola', manual: true, origen: 'persona', emisor: { tipo: 'gsg' as const, usuarioId: '7' } };

  it('un mensaje con emisor «gsg» no sale; lo demás sí', async () => {
    const { send, sender } = crear(true);
    const r = await sender.send(deGsg as never);
    expect(r).toMatchObject({ ok: false, blocked: true, code: 'filtro_gsg' });
    expect(send).not.toHaveBeenCalled();
    await sender.send({ ...deGsg, emisor: undefined } as never);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('con el filtro apagado el mensaje de GSG sale', async () => {
    const { send, sender } = crear(false);
    expect((await sender.send(deGsg as never)).ok).toBe(true);
    expect(send).toHaveBeenCalledTimes(1);
  });
});

describe('EN_DESPACHO con el motorizado: el aviso de entrada', () => {
  const ahora = new Date('2026-12-10T15:00:00Z');
  it('lee el motorizado con sus alias y lo exige con EN_DESPACHO', () => {
    expect(leerAvisos({ ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre: 'Kevin', telefono: '999 999 999' } }, ahora))
      .toMatchObject({ avisos: [{ ruta: 'D-1', motorizado: { nombre: 'Kevin', telefono: '999999999' } }] });
    expect(leerAvisos({ ruta: 'D-1', estado: 'En despacho', motorizadoNombre: 'Kevin Ríos', telefonoMotorizado: '+51 999-999-998' }, ahora))
      .toMatchObject({ avisos: [{ motorizado: { nombre: 'Kevin Ríos', telefono: '999999998' } }] });
    expect(leerAvisos({ ruta: 'D-1', estado: 'EN_DESPACHO' }, ahora)).toMatchObject({ campo: 'motorizado.nombre' });
    expect(leerAvisos({ ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre: 'Kevin' } }, ahora)).toMatchObject({ campo: 'motorizado.telefono' });
    for (const telefono of ['12345', '899999999', '9999999999', '99999999a']) {
      expect(leerAvisos({ ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre: 'Kevin', telefono } }, ahora), telefono).toMatchObject({ campo: 'motorizado.telefono' });
    }
    for (const nombre of ['Kevin https://x.pe', 'Kevin\nescribe a', 'www.malo.com', '*Kevin*', '12345', 'a'.repeat(61)]) {
      expect(leerAvisos({ ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre, telefono: '999999999' } }, ahora), nombre).toMatchObject({ campo: 'motorizado.nombre' });
    }
    // Con otro estado los datos del motorizado no se toman: GSG solo los da en despacho.
    const otro = leerAvisos({ ruta: 'D-1', estado: 'EN RUTA', motorizado: { nombre: 'Kevin', telefono: '999999999' } }, ahora);
    expect('avisos' in otro && otro.avisos[0]!.motorizado).toBeUndefined();
  });

  it('el webhook contesta 400 si EN_DESPACHO viene sin motorizado', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      const r = await avisar(e, { ruta: 'D-100', estado: 'EN_DESPACHO' });
      expect(r.statusCode).toBe(400);
      expect(r.json().detalles[0].campo).toBe('motorizado.nombre');
    } finally {
      await e.cerrar();
    }
  });

  it('una lista no es todo o nada: lo mal escrito vuelve en «rechazados» y lo demás se procesa', () => {
    const bien = { ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre: 'Kevin', telefono: '999999999' } };
    const mal = { ruta: 'D-2', estado: 'EN_DESPACHO', motorizado: { nombre: 'Luis', telefono: '12345' } };
    const r = leerAvisos([bien, mal, { ruta: 'D-3', estado: 'SALIDA_ANULADA' }], ahora);
    expect(r).toMatchObject({ avisos: [{ ruta: 'D-1' }, { ruta: 'D-3' }], rechazados: [{ indice: 1, ruta: 'D-2', campo: 'avisos[1].motorizado.telefono' }] });
    expect(leerAvisos({ avisos: [bien, 'no es un aviso'] }, ahora)).toMatchObject({ rechazados: [{ indice: 1, ruta: null, campo: 'avisos[1].cuerpo' }] });
    // Si no se lee ninguno, la llamada entera es un error; un aviso suelto mal escrito, tambien.
    expect(leerAvisos([mal, mal], ahora)).toMatchObject({ campo: 'avisos[0].motorizado.telefono', error: expect.stringMatching(/^Ningún aviso de la lista/) });
    expect(leerAvisos(mal, ahora)).toMatchObject({ campo: 'motorizado.telefono' });
  });

  it('el webhook procesa la lista del «Check salida» aunque una ruta venga mal', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      const r = await e.app.inject({
        method: 'POST', url: '/api/v1/rutas/estado', headers: { 'x-webhook-secret': SECRETO },
        payload: [
          { ruta: 'D-1', estado: 'EN_DESPACHO', motorizado: { nombre: 'Kevin', telefono: '999999999' } },
          { ruta: 'D-2', estado: 'EN_DESPACHO', motorizado: { nombre: 'Luis' } },
          { ruta: 'D-3', estado: 'ENTREGADO' },
        ],
      });
      expect(r.statusCode).toBe(202);
      expect(r.json()).toMatchObject({ recibidos: 2, rechazados: [{ indice: 1, ruta: 'D-2', campo: 'avisos[1].motorizado.telefono' }] });
      expect(r.json().detalle).toMatch(/1 aviso de la lista no se pudo leer/);
      const todosMal = await e.app.inject({
        method: 'POST', url: '/api/v1/rutas/estado', headers: { 'x-webhook-secret': SECRETO },
        payload: { avisos: [{ ruta: 'D-2', estado: 'EN_DESPACHO' }] },
      });
      expect(todosMal.statusCode).toBe(400);
    } finally {
      await e.cerrar();
    }
  });
});

describe('SALIDA_ANULADA: despacho anula el «Check salida»', () => {
  async function anular(e: EscenarioEntregas) {
    e.avanzar(1);
    const r = await avisar(e, { ruta: 'D-100', estado: 'SALIDA_ANULADA', fecha: e.ahora().toISOString() });
    expect(r.statusCode).toBe(202);
    return procesado(e);
  }

  it('quita el motorizado sin escribirle al cliente; la siguiente salida le vuelve a avisar', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(1);
      const antes = e.textosA(tel).length;

      const ev = await anular(e);
      expect(ev.resultado).toBe('aplicado');
      expect(ev.detalle).toMatch(/Salida anulada.*1 con el motorizado quitado/);
      expect(e.textosA(tel)).toHaveLength(antes);
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      expect(p.datosEnvio?.motorizadoNombre).toBeUndefined();
      expect(p.datosEnvio?.telefonoMotorizado).toBeUndefined();
      expect(p.datosEnvio?.tracking).toBe('D-100');
      expect((await e.repos.entregas.eventos(p.id)).some((x) => x.payload?.salidaAnulada === true && /anuló la salida/.test(x.detalle ?? ''))).toBe(true);

      // Vuelve a salir con el mismo motorizado: es una salida nueva y se avisa.
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(2);
      expect((await e.repos.entregas.porTracking('D-100'))!.datosEnvio).toMatchObject({ motorizadoNombre: 'Kevin' });
    } finally {
      await e.cerrar();
    }
  });

  it('un ir y venir de salidas tiene tope: como mucho 4 avisos en todo el pedido', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      const motorizados = [['Kevin', '999999991'], ['Luis', '999999992'], ['Pedro', '999999993'], ['Juan', '999999994'], ['Rosa', '999999995']] as const;
      for (const [i, [nombre, telefono]] of motorizados.entries()) {
        if (i) await anular(e);
        await despacho(e, { nombre, telefono });
      }
      expect(avisosMotorizado(e)).toHaveLength(4);
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      expect((await e.repos.entregas.eventos(p.id)).some((x) => /contando las salidas anuladas/.test(x.detalle ?? ''))).toBe(true);
    } finally {
      await e.cerrar();
    }
  });

  it('una anulación vieja no pisa una salida posterior', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      const vieja = new Date(e.ahora().getTime()).toISOString();
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      const r = await avisar(e, { ruta: 'D-100', estado: 'SALIDA_ANULADA', fecha: vieja });
      expect(r.statusCode).toBe(202);
      expect((await procesado(e)).resultado).toBe('ignorado_viejo');
      expect((await e.repos.entregas.porTracking('D-100'))!.datosEnvio).toMatchObject({ motorizadoNombre: 'Kevin' });
    } finally {
      await e.cerrar();
    }
  });
});

describe('EN_DESPACHO con el motorizado: el aviso al cliente', () => {
  it('sale una vez con el nombre y el número; el mismo motorizado no se repite; otro lo corrige; el tercero no sale', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);

      const ev = await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(ev.resultado).toBe('aplicado');
      expect(ev.detalle).toMatch(/1 aviso al cliente/);
      expect(ev.detalle).not.toContain('999');
      expect(avisosMotorizado(e)).toEqual(['¡Hola Ana! Tu pedido D-100 ya lo tiene el motorizado. Te dejo sus datos: Kevin, número de contacto: +51 999 999 999. Llega hoy de 2 de la tarde a 8 de la noche.']);
      // El motorizado queda en el pedido (lo usan el cierre y UBI REGISTRADA).
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      expect(p.datosEnvio).toMatchObject({ motorizadoNombre: 'Kevin', telefonoMotorizado: '999999999' });

      const repetido = await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(repetido.detalle).toMatch(/ya avisado/);
      expect(avisosMotorizado(e)).toHaveLength(1);

      await despacho(e, { nombre: 'Luis', telefono: '988888888' });
      expect(avisosMotorizado(e)).toHaveLength(2);
      expect(avisosMotorizado(e)[1]).toContain('Luis, número de contacto: +51 988 888 888');

      const tercero = await despacho(e, { nombre: 'Pedro', telefono: '977777777' });
      expect(tercero.detalle).toMatch(/sin enviar/);
      expect(avisosMotorizado(e)).toHaveLength(2);
      const eventos = await e.repos.entregas.eventos(p.id);
      expect(eventos.filter((x) => x.payload?.avisoMotorizado === true && x.payload?.enviado === true)).toHaveLength(2);
      expect(eventos.some((x) => /el máximo/.test(x.detalle ?? ''))).toBe(true);
    } finally {
      await e.cerrar();
    }
  });

  it('el texto se edita en los ajustes', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      await e.entregas.guardarAjustes({ textos: { ...e.entregas.ajustes().textos, avisoMotorizado: '{nombre}, tu pedido ya lo tiene el motorizado {motorizado} ({telefonoMotorizado}).' } });
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toEqual(['Ana, tu pedido ya lo tiene el motorizado Kevin (+51 999 999 999).']);
    } finally {
      await e.cerrar();
    }
  });

  it('fuera de la ventana de 24 h no sale sin la plantilla aprobada; con ella, sale la plantilla', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await conUbicacion(e);
      const sin = await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(sin.detalle).toMatch(/sin enviar/);
      expect(e.mensajesA(tel)).toHaveLength(0);
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      expect((await e.repos.entregas.eventos(p.id)).some((x) => /fuera de la ventana no se le escribe/.test(x.detalle ?? ''))).toBe(true);

      await e.repos.templates.upsert({ name: PLANTILLA_AVISO_MOTORIZADO, language: 'es', category: 'UTILITY', status: 'APPROVED', quality: 'GREEN', variables: 4, body: 'Hola {{1}}, tu pedido {{2}} lo tiene {{3}} ({{4}}).', aprobadaAt: new Date('2026-01-01T00:00:00Z') });
      await despacho(e, { nombre: 'Luis', telefono: '988888888' });
      const plantillas = e.mensajesA(tel).filter((m) => m.kind === 'template');
      expect(plantillas).toHaveLength(1);
      expect(JSON.stringify(plantillas[0])).toContain(PLANTILLA_AVISO_MOTORIZADO);
    } finally {
      await e.cerrar();
    }
  });

  it('no sale si el número del motorizado es el del cliente', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      const ev = await despacho(e, { nombre: 'Kevin', telefono: tel });
      expect(ev.detalle).toMatch(/mismo del cliente/);
      expect(avisosMotorizado(e)).toHaveLength(0);
    } finally {
      await e.cerrar();
    }
  });

  it('sale aunque el cliente ya recibió UBI REGISTRADA (el silencio es para lo automático, no para el aviso de GSG)', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await e.trabajar();
      await e.contesta(tel, { pin: { lat: -12.0464, lng: -77.0428 } });
      await e.trabajar();
      expect(e.textosA(tel).some((t) => /registr/i.test(t))).toBe(true);
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });
});

describe('flujo acordado (10/12): ubicación registrada, horario y sin avisos duplicados', () => {
  it('sin ubicación registrada no sale el aviso y queda anotado; con ella, el siguiente EN_DESPACHO sí avisa', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      const sin = await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(sin.detalle).toMatch(/sin enviar/);
      expect(avisosMotorizado(e)).toHaveLength(0);
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      expect(p.datosEnvio).toMatchObject({ motorizadoNombre: 'Kevin' });
      expect((await e.repos.entregas.eventos(p.id)).some((x) => /todavía no registró su ubicación/.test(x.detalle ?? ''))).toBe(true);

      await conUbicacion(e);
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });

  it('el aviso dice cuándo llega con el horario que GSG mandó en el pedido', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido({ horarioEntrega: { desde: '14:00', hasta: '18:00' } }));
      await enVentana(e);
      await conUbicacion(e);
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(1);
      expect(avisosMotorizado(e)[0]).toMatch(/Kevin, número de contacto: \+51 999 999 999\. Llega hoy de 2 de la tarde a 6 de la noche\.$/);
    } finally {
      await e.cerrar();
    }
  });

  it('la misma ruta dos veces en una lista no le escribe dos veces al cliente', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      e.avanzar(1);
      const aviso = { ruta: 'D-100', estado: 'EN_DESPACHO', fecha: e.ahora().toISOString(), motorizado: { nombre: 'Kevin', telefono: '999999999' } };
      const r = await avisar(e, { avisos: [aviso, aviso] });
      expect(r.statusCode).toBe(202);
      expect(r.json().recibidos).toBe(2);
      await procesado(e);
      expect(avisosMotorizado(e)).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });

  it('un reintento de GSG que llega mientras el primero se procesa no duplica el aviso', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      e.avanzar(1);
      const aviso = { ruta: 'D-100', estado: 'EN_DESPACHO', fecha: e.ahora().toISOString(), motorizado: { nombre: 'Kevin', telefono: '999999999' } };
      // Una base real tarda: se ensancha el hueco entre leer los avisos ya enviados y anotar el nuevo.
      const eventosOriginal = e.repos.entregas.eventos.bind(e.repos.entregas);
      e.repos.entregas.eventos = async (...a: Parameters<typeof eventosOriginal>) => { const leidos = await eventosOriginal(...a); await new Promise((r) => setTimeout(r, 20)); return leidos; };
      // Como GSG: la segunda llamada sale al recibir el 202 de la primera, sin esperar a que se procese.
      const a = await avisar(e, aviso);
      const b = await avisar(e, aviso);
      expect([a.statusCode, b.statusCode]).toEqual([202, 202]);
      await procesado(e);
      expect(avisosMotorizado(e)).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });

  it('una anulación vieja que llega junto a una salida nueva no le quita el motorizado', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      await conUbicacion(e);
      const vieja = e.ahora().toISOString();
      e.avanzar(1);
      const salida = { ruta: 'D-100', estado: 'EN_DESPACHO', fecha: e.ahora().toISOString(), motorizado: { nombre: 'Kevin', telefono: '999999999' } };
      // Una base real tarda: se ensancha el hueco entre leer la ultima fecha aplicada a la ruta y guardar la nueva.
      const rutaOriginal = e.repos.rutasGsg.ruta.bind(e.repos.rutasGsg);
      e.repos.rutasGsg.ruta = async (...a: Parameters<typeof rutaOriginal>) => { const leida = await rutaOriginal(...a); await new Promise((r) => setTimeout(r, 20)); return leida; };
      await avisar(e, salida);
      await avisar(e, { ruta: 'D-100', estado: 'SALIDA_ANULADA', fecha: vieja });
      await procesado(e);
      expect((await e.repos.entregas.porTracking('D-100'))!.datosEnvio).toMatchObject({ motorizadoNombre: 'Kevin' });
      expect(e.repos.rutasGsg._eventos.find((x) => x.estado === 'SALIDA_ANULADA')?.resultado).toBe('ignorado_viejo');
    } finally {
      await e.cerrar();
    }
  });
});

describe('el arreglo no frena mensajes', () => {
  it('un cliente en «cambio de ubicación» (ya tenía una registrada) sí recibe el aviso del motorizado', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);
      const p = (await e.repos.entregas.porTracking('D-100'))!;
      await e.repos.entregas.actualizar(p.id, { ubicacionEstado: 'pendiente', lat: null, lng: null, ubicacionAnteriorLat: -12.0464, ubicacionAnteriorLng: -77.0428, ubicacionCambioPedidoAt: e.ahora() });
      await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(avisosMotorizado(e)).toHaveLength(1);
    } finally {
      await e.cerrar();
    }
  });

  it('un aviso colgado no frena para siempre los siguientes de su ruta (espera como mucho ESPERA_MAXIMA_COLA_MS)', async () => {
    const e = await crearEscenarioEntregas();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const rutaOriginal = e.repos.rutasGsg.ruta.bind(e.repos.rutasGsg);
      let primera = true;
      e.repos.rutasGsg.ruta = (...a: Parameters<typeof rutaOriginal>) => {
        if (primera) {
          primera = false;
          return new Promise(() => undefined); // la base no contesta nunca
        }
        return rutaOriginal(...a);
      };
      const servicio = crearServicioRutasGsg({ repos: e.repos, ahora: e.ahora });
      const fecha = e.ahora();
      await servicio.recibir({ ruta: 'R-1', estado: 'EN RUTA', fecha });
      const segundo = await servicio.recibir({ ruta: 'R-1', estado: 'ENTREGADO', fecha });
      let listo = false;
      void segundo.procesado.then(() => (listo = true));
      await vi.advanceTimersByTimeAsync(ESPERA_MAXIMA_COLA_MS - 1000);
      expect(listo).toBe(false);
      await vi.advanceTimersByTimeAsync(2000);
      expect(listo).toBe(true);
      expect((await segundo.procesado).resultado).toBe('sin_pedidos');
    } finally {
      vi.useRealTimers();
      await e.cerrar();
    }
  });
});
