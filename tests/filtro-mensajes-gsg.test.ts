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
import { crearClaveDePrueba } from './fakes.js';
import { huellaSecreto, leerAvisos } from '../src/rutas-gsg/servicio.js';
import { PERMISOS_GSG } from '../src/auth/permisos.js';
import { conReglaGsg, type PuertaReglaGsg } from '../src/entregas/regla-gsg.js';
import { esMensajeDeGsg } from '../src/api/v1/filtro-mensajes-gsg.js';
import { PLANTILLA_AVISO_MOTORIZADO } from '../src/entregas/aviso-motorizado.js';
import type { Sender } from '../src/outbound/sender.js';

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
const avisosMotorizado = (e: EscenarioEntregas) => e.textosA(tel).filter((t) => /ya lo tiene el motorizado/.test(t));

describe('filtro de mensajes de GSG: la entrada', () => {
  it('encendido de fábrica: la API 4 contesta 403 MENSAJES_GSG_FILTRADOS y no sale nada', async () => {
    const e = await crearEscenarioEntregas();
    try {
      expect(e.entregas.ajustes().filtroMensajesGsg).toBe(true);
      await e.api.post('/api/v1/entregas', pedido());
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG, 'mensajes:enviar'], 'GSG');
      for (const [url, cuerpo] of [
        ['/api/v1/chat', { tracking: 'D-100', texto: 'Hola, soy tu motorizado', idExterno: 'f-1', usuario: { id: 7, nombre: 'Juan', rol: 'motorizado' } }],
        ['/api/v1/send-message', { chat_id: 'D-100', message: 'Hola', idExterno: 'f-2' }],
      ] as const) {
        const r = await llamar(e, url, gsg, cuerpo);
        expect(r.statusCode, url).toBe(403);
        expect(r.json()).toMatchObject({ ok: false, codigo: 'MENSAJES_GSG_FILTRADOS' });
      }
      // Ni con la clave de todo: la API 4 es solo de GSG.
      expect((await e.api.post('/api/v1/chat', { tracking: 'D-100', texto: 'x', idExterno: 'f-3', usuario: { id: 7 } })).status).toBe(403);
      expect(e.mensajesA(tel)).toHaveLength(0);
      // Queda en la actividad (una vez por minuto y ruta) y en el contador.
      const act = await e.repos.actividad.listar({ limit: 20, offset: 0, accion: 'gsg.mensajeFiltrado' });
      expect(act.items.length).toBe(2);
      expect(JSON.stringify(act.items)).not.toContain(tel);
      const estado = await e.api.get<{ activo: boolean; intentos: number }>('/admin/gsg/filtro-mensajes');
      expect(estado.body).toMatchObject({ activo: true, intentos: 3 });
    } finally {
      await e.cerrar();
    }
  });

  it('POST /api/v1/mensajes: filtrado para la clave de GSG; Stoky y la clave general siguen', async () => {
    const e = await crearEscenarioEntregas();
    try {
      const cuerpo = { telefono: '51911000001', texto: 'Tu pedido P-1024 ya salió' };
      const gsg = await crearClaveDePrueba(e.repos, [...PERMISOS_GSG, 'mensajes:enviar'], 'GSG');
      const r = await llamar(e, '/api/v1/mensajes', gsg, cuerpo);
      expect(r.statusCode).toBe(403);
      expect(r.json().codigo).toBe('MENSAJES_GSG_FILTRADOS');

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
});

describe('EN_DESPACHO con el motorizado: el aviso al cliente', () => {
  it('sale una vez con el nombre y el número; el mismo motorizado no se repite; otro lo corrige; el tercero no sale', async () => {
    const e = await crearEscenarioEntregas();
    try {
      await conSecreto(e);
      await e.api.post('/api/v1/entregas', pedido());
      await enVentana(e);

      const ev = await despacho(e, { nombre: 'Kevin', telefono: '999999999' });
      expect(ev.resultado).toBe('aplicado');
      expect(ev.detalle).toMatch(/1 aviso al cliente/);
      expect(ev.detalle).not.toContain('999');
      expect(avisosMotorizado(e)).toEqual(['¡Hola Ana! Tu pedido D-100 ya lo tiene el motorizado. Te dejo sus datos: Kevin, número de contacto: +51 999 999 999.']);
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
