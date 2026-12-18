/**
 * La bandeja de mensajes de GSG (pedido del dueño, 11/12).
 *
 * GSG ya no le escribe al cliente por su cuenta. Lo que GSG manda para el
 * cliente (la API 4, o POST /api/v1/mensajes con su clave) no sale: se queda
 * aqui y una persona de GSGchat lo revisa, lo corrige si hace falta y lo
 * envia ella (o lo descarta). Tabla `mensajes_gsg_retenidos` (migracion 022).
 *
 * Estados: pendiente → enviando → enviado, o pendiente → descartado. «enviando»
 * es el candado: dos personas que pulsan «Enviar» a la vez no lo mandan dos
 * veces. Si el envio falla vuelve a pendiente con el motivo.
 */

import type { Pool } from './pool.js';

export type EstadoRetenido = 'pendiente' | 'enviando' | 'enviado' | 'descartado';
export const ESTADOS_RETENIDO: readonly EstadoRetenido[] = ['pendiente', 'enviando', 'enviado', 'descartado'];

/** El archivo que GSG mando, ya bajado a la carpeta de medios (se envia sin volver a pedirlo). */
export interface MediaRetenida {
  id: string;
  kind: 'image' | 'video' | 'audio' | 'document';
  mimeType: string;
  nombre: string | null;
  voz: boolean;
}

export interface MensajeRetenido {
  id: number;
  /** Por donde entro: /api/v1/chat, /api/v1/send-message o /api/v1/mensajes. */
  ruta: string;
  /** El id que GSG le puso (idExterno o Idempotency-Key): con el, un reintento no se apunta dos veces. */
  idExterno: string | null;
  tracking: string | null;
  phone: string;
  texto: string | null;
  media: MediaRetenida | null;
  /** Quien lo escribio en GSG (el motorizado, un operador). */
  autorId: string | null;
  autorNombre: string | null;
  autorRol: string | null;
  /** El nombre de la clave de API con la que llego. */
  clave: string | null;
  estado: EstadoRetenido;
  recibidoAt: Date;
  resueltoAt: Date | null;
  /** Quien de GSGchat lo envio o lo descarto. */
  resueltoPor: string | null;
  /** Lo que salio de verdad (puede haberlo corregido). */
  textoEnviado: string | null;
  wamid: string | null;
  /** Por que no salio la ultima vez que se intento. */
  ultimoError: string | null;
}

export type NuevoRetenido = Pick<MensajeRetenido, 'ruta' | 'idExterno' | 'tracking' | 'phone' | 'texto' | 'media' | 'autorId' | 'autorNombre' | 'autorRol' | 'clave' | 'recibidoAt'>;

export interface MensajesGsgRetenidosRepo {
  /** Lo apunta como pendiente. Si ese idExterno ya estaba, devuelve el de antes (`nuevo: false`). */
  guardar(m: NuevoRetenido): Promise<{ retenido: MensajeRetenido; nuevo: boolean }>;
  obtener(id: number): Promise<MensajeRetenido | null>;
  porIdExterno(idExterno: string): Promise<MensajeRetenido | null>;
  /** Los mas nuevos primero. */
  listar(filtro: { estado?: EstadoRetenido; limite: number }): Promise<MensajeRetenido[]>;
  contar(): Promise<Record<EstadoRetenido, number>>;
  /** pendiente → enviando. false si ya no estaba pendiente (otro lo tomo, o ya se resolvio). */
  tomar(id: number): Promise<boolean>;
  /** enviando → enviado. */
  marcarEnviado(id: number, r: { por: string; texto: string | null; wamid: string | null; at: Date }): Promise<void>;
  /** enviando → pendiente, con el motivo. */
  soltar(id: number, error: string): Promise<void>;
  /** pendiente → descartado. false si ya no estaba pendiente. */
  descartar(id: number, r: { por: string; at: Date }): Promise<boolean>;
}

interface Fila {
  id: number | string;
  ruta: string;
  id_externo: string | null;
  tracking: string | null;
  phone: string;
  texto: string | null;
  media: string | null;
  autor_id: string | null;
  autor_nombre: string | null;
  autor_rol: string | null;
  clave: string | null;
  estado: string;
  recibido_at: Date | string;
  resuelto_at: Date | string | null;
  resuelto_por: string | null;
  texto_enviado: string | null;
  wamid: string | null;
  ultimo_error: string | null;
}

const fecha = (v: Date | string): Date => (v instanceof Date ? v : new Date(v));

function mediaDe(crudo: string | null): MediaRetenida | null {
  if (!crudo) return null;
  try {
    const m = JSON.parse(crudo) as MediaRetenida;
    return m && typeof m.id === 'string' ? m : null;
  } catch {
    return null;
  }
}

const deFila = (r: Fila): MensajeRetenido => ({
  id: Number(r.id),
  ruta: r.ruta,
  idExterno: r.id_externo,
  tracking: r.tracking,
  phone: r.phone,
  texto: r.texto,
  media: mediaDe(r.media),
  autorId: r.autor_id,
  autorNombre: r.autor_nombre,
  autorRol: r.autor_rol,
  clave: r.clave,
  estado: (ESTADOS_RETENIDO as readonly string[]).includes(r.estado) ? (r.estado as EstadoRetenido) : 'pendiente',
  recibidoAt: fecha(r.recibido_at),
  resueltoAt: r.resuelto_at ? fecha(r.resuelto_at) : null,
  resueltoPor: r.resuelto_por,
  textoEnviado: r.texto_enviado,
  wamid: r.wamid,
  ultimoError: r.ultimo_error,
});

const conteoVacio = (): Record<EstadoRetenido, number> => ({ pendiente: 0, enviando: 0, enviado: 0, descartado: 0 });

export function crearMensajesGsgRetenidosRepo(pool: Pool): MensajesGsgRetenidosRepo {
  const obtener = async (id: number) => {
    const { rows } = await pool.query<Fila>('select * from mensajes_gsg_retenidos where id = $1', [id]);
    return rows[0] ? deFila(rows[0]) : null;
  };
  const porIdExterno = async (idExterno: string) => {
    const { rows } = await pool.query<Fila>('select * from mensajes_gsg_retenidos where id_externo = $1', [idExterno]);
    return rows[0] ? deFila(rows[0]) : null;
  };
  return {
    async guardar(m) {
      // El indice unico de id_externo frena el reintento que llega a la vez (sin id, no hay duplicado posible).
      const { rowCount, insertId } = await pool.query(
        `insert ignore into mensajes_gsg_retenidos (ruta, id_externo, tracking, phone, texto, media, autor_id, autor_nombre, autor_rol, clave, estado, recibido_at)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'pendiente',$11)`,
        [m.ruta, m.idExterno, m.tracking, m.phone, m.texto, m.media ? JSON.stringify(m.media) : null, m.autorId, m.autorNombre, m.autorRol, m.clave, m.recibidoAt],
      );
      if ((rowCount ?? 0) > 0 && insertId) return { retenido: (await obtener(insertId))!, nuevo: true };
      const previo = m.idExterno ? await porIdExterno(m.idExterno) : null;
      if (!previo) throw new Error('no se pudo guardar el mensaje de GSG en la bandeja');
      return { retenido: previo, nuevo: false };
    },
    obtener,
    porIdExterno,
    async listar({ estado, limite }) {
      const { rows } = estado
        ? await pool.query<Fila>(`select * from mensajes_gsg_retenidos where estado = $1 order by id desc limit ${Math.max(1, Math.min(500, Math.trunc(limite)))}`, [estado])
        : await pool.query<Fila>(`select * from mensajes_gsg_retenidos order by id desc limit ${Math.max(1, Math.min(500, Math.trunc(limite)))}`);
      return rows.map(deFila);
    },
    async contar() {
      const { rows } = await pool.query<{ estado: string; n: number | string }>('select estado, count(*) as n from mensajes_gsg_retenidos group by estado');
      const c = conteoVacio();
      for (const r of rows) if ((ESTADOS_RETENIDO as readonly string[]).includes(r.estado)) c[r.estado as EstadoRetenido] = Number(r.n);
      return c;
    },
    async tomar(id) {
      const { rowCount } = await pool.query(`update mensajes_gsg_retenidos set estado = 'enviando' where id = $1 and estado = 'pendiente'`, [id]);
      return (rowCount ?? 0) > 0;
    },
    async marcarEnviado(id, r) {
      await pool.query(
        `update mensajes_gsg_retenidos set estado = 'enviado', resuelto_at = $2, resuelto_por = $3, texto_enviado = $4, wamid = $5, ultimo_error = null where id = $1`,
        [id, r.at, r.por, r.texto, r.wamid],
      );
    },
    async soltar(id, error) {
      await pool.query(`update mensajes_gsg_retenidos set estado = 'pendiente', ultimo_error = $2 where id = $1 and estado = 'enviando'`, [id, error.slice(0, 1000)]);
    },
    async descartar(id, r) {
      const { rowCount } = await pool.query(
        `update mensajes_gsg_retenidos set estado = 'descartado', resuelto_at = $2, resuelto_por = $3 where id = $1 and estado = 'pendiente'`,
        [id, r.at, r.por],
      );
      return (rowCount ?? 0) > 0;
    },
  };
}

/** En memoria, para las pruebas (y para quien arranca sin base). */
export function crearMensajesGsgRetenidosEnMemoria(): MensajesGsgRetenidosRepo & { _filas: MensajeRetenido[] } {
  const filas: MensajeRetenido[] = [];
  let siguiente = 1;
  const copia = (m: MensajeRetenido): MensajeRetenido => ({ ...m, media: m.media ? { ...m.media } : null });
  const buscar = (id: number) => filas.find((f) => f.id === id);
  return {
    _filas: filas,
    async guardar(m) {
      const previo = m.idExterno ? filas.find((f) => f.idExterno === m.idExterno) : undefined;
      if (previo) return { retenido: copia(previo), nuevo: false };
      const fila: MensajeRetenido = { ...m, id: siguiente++, estado: 'pendiente', resueltoAt: null, resueltoPor: null, textoEnviado: null, wamid: null, ultimoError: null };
      filas.push(fila);
      return { retenido: copia(fila), nuevo: true };
    },
    async obtener(id) {
      const f = buscar(id);
      return f ? copia(f) : null;
    },
    async porIdExterno(idExterno) {
      const f = filas.find((x) => x.idExterno === idExterno);
      return f ? copia(f) : null;
    },
    async listar({ estado, limite }) {
      return filas
        .filter((f) => !estado || f.estado === estado)
        .sort((a, b) => b.id - a.id)
        .slice(0, limite)
        .map(copia);
    },
    async contar() {
      const c = conteoVacio();
      for (const f of filas) c[f.estado]++;
      return c;
    },
    async tomar(id) {
      const f = buscar(id);
      if (!f || f.estado !== 'pendiente') return false;
      f.estado = 'enviando';
      return true;
    },
    async marcarEnviado(id, r) {
      const f = buscar(id);
      if (!f) return;
      Object.assign(f, { estado: 'enviado', resueltoAt: r.at, resueltoPor: r.por, textoEnviado: r.texto, wamid: r.wamid, ultimoError: null });
    },
    async soltar(id, error) {
      const f = buscar(id);
      if (f && f.estado === 'enviando') Object.assign(f, { estado: 'pendiente', ultimoError: error.slice(0, 1000) });
    },
    async descartar(id, r) {
      const f = buscar(id);
      if (!f || f.estado !== 'pendiente') return false;
      Object.assign(f, { estado: 'descartado', resueltoAt: r.at, resueltoPor: r.por });
      return true;
    },
  };
}
