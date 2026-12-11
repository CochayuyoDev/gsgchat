/**
 * Mensajes de GSG (pedido del dueño, 11/12): la bandeja de lo que GSG manda
 * para un cliente. GSG ya no le escribe al cliente por su cuenta: su mensaje
 * se queda aqui y una persona lo revisa, lo corrige si hace falta y lo envia
 * (o lo descarta). Las rutas estan en src/api/v1/filtro-mensajes-gsg.ts.
 */
import { appShell } from './shell.js';

const CSS = `
.mg-wrap{max-width:980px;margin:0 auto}
.mg-intro{color:var(--texto-suave,#555);margin:0 0 16px;line-height:1.5}
.mg-estado{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:0 0 16px}
.mg-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:0 0 16px}
.mg-tab{font:inherit;padding:8px 14px;border-radius:999px;border:1px solid var(--borde);background:var(--superficie);color:var(--texto);cursor:pointer;min-height:44px}
.mg-tab[aria-selected="true"]{background:var(--primario);border-color:var(--primario);color:#fff}
.mg-tab .n{font-weight:700;margin-left:4px}
.mg-lista{display:grid;gap:14px}
.mg-card{background:var(--superficie);border:1px solid var(--borde);border-radius:12px;padding:16px}
.mg-cab{display:flex;flex-wrap:wrap;gap:6px 14px;align-items:baseline;margin-bottom:10px}
.mg-cab b{font-size:1.05em}
.mg-meta{color:var(--texto-suave,#666);font-size:.92em}
.mg-card textarea{width:100%;min-height:84px;font:inherit;padding:10px;border:1px solid var(--borde);border-radius:8px;background:var(--superficie);color:var(--texto);resize:vertical;box-sizing:border-box}
.mg-texto{white-space:pre-wrap;background:var(--fondo,#f6f7f9);border-radius:8px;padding:10px;margin:0}
.mg-archivo{margin:8px 0}
.mg-archivo img,.mg-archivo video{max-width:100%;max-height:260px;border-radius:8px;display:block}
.mg-acciones{display:flex;flex-wrap:wrap;gap:8px;margin-top:12px;align-items:center}
.mg-acciones .btn{min-height:44px}
.mg-error{color:var(--rojo);margin:8px 0 0}
.mg-vacio{text-align:center;padding:32px 16px;color:var(--texto-suave,#666);background:var(--superficie);border:1px dashed var(--borde);border-radius:12px}
#mg-aviso{min-height:1.4em;margin:0 0 10px}
#mg-aviso.error{color:var(--rojo)}
`;

const CONTENIDO = `<div class="mg-wrap">
  <p class="mg-intro">GSG ya no le escribe al cliente por su cuenta. Cuando GSG (un motorizado o un operador) manda un mensaje para un cliente, <b>no sale solo</b>: llega aquí. Revísalo, corrígelo si hace falta y pulsa <b>Enviar al cliente</b>; sale firmado por ti. Si no debe salir, <b>Descártalo</b>.</p>
  <div class="mg-estado" id="mg-estado"></div>
  <p id="mg-aviso" role="status" aria-live="polite"></p>
  <div class="mg-tabs" role="tablist" aria-label="Qué mensajes ver">
    <button class="mg-tab" role="tab" type="button" data-estado="pendiente" aria-selected="true">Por enviar <span class="n" data-n="pendiente">0</span></button>
    <button class="mg-tab" role="tab" type="button" data-estado="enviado" aria-selected="false">Enviados <span class="n" data-n="enviado">0</span></button>
    <button class="mg-tab" role="tab" type="button" data-estado="descartado" aria-selected="false">Descartados <span class="n" data-n="descartado">0</span></button>
  </div>
  <div class="mg-lista" id="mg-lista" aria-live="polite"></div>
</div>`;

const SCRIPT = String.raw`(function(){
  var $ = function(id){ return document.getElementById(id); };
  var estadoVisto = 'pendiente';
  var ROLES = { motorizado: 'Motorizado', operador: 'Operador', supervisor: 'Supervisor' };
  function esc(v){ return String(v == null ? '' : v).replace(/[&<>"']/g, function(c){ return { '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[c]; }); }
  function hora(iso){ if (!iso) return ''; var d = new Date(iso); return d.toLocaleString('es-PE', { day: '2-digit', month: '2-digit', hour: 'numeric', minute: '2-digit' }); }
  function aviso(t, error){ var a = $('mg-aviso'); a.textContent = t || ''; a.className = error ? 'error' : ''; }
  async function api(url, opts){
    var r = await fetch(url, Object.assign({ credentials: 'same-origin' }, opts || {}));
    if (r.status === 401) { location.href = '/login'; throw Error('Inicia sesión.'); }
    var d = {}; try { d = await r.json(); } catch (e) {}
    if (!r.ok) { var err = Error(d.error || 'No se pudo completar.'); err.estado = d.estado; throw err; }
    return d;
  }
  function quien(a){
    var partes = [];
    if (a.nombre) partes.push(esc(a.nombre));
    if (a.rol) partes.push(esc(ROLES[a.rol] || a.rol));
    if (!partes.length && a.id) partes.push('usuario ' + esc(a.id));
    return partes.length ? partes.join(' · ') : 'GSG';
  }
  function archivoHtml(m){
    var f = m.archivo; if (!f) return '';
    var url = esc(f.url);
    if (f.tipo === 'image') return '<div class="mg-archivo"><a href="' + url + '" target="_blank" rel="noopener"><img src="' + url + '" alt="Foto que mandó GSG"></a></div>';
    if (f.tipo === 'video') return '<div class="mg-archivo"><video src="' + url + '" controls preload="metadata"></video></div>';
    if (f.tipo === 'audio') return '<div class="mg-archivo"><audio src="' + url + '" controls preload="metadata"></audio></div>';
    return '<div class="mg-archivo"><a href="' + url + '" target="_blank" rel="noopener">📎 ' + esc(f.nombre || 'Documento') + '</a></div>';
  }
  function tarjeta(m){
    var cab = '<div class="mg-cab"><b>' + (m.tracking ? 'Pedido ' + esc(m.tracking) : 'Cliente') + '</b>' +
      '<span class="mg-meta">Para ' + esc(m.telefono) + '</span>' +
      '<span class="mg-meta">De ' + quien(m.autor) + '</span>' +
      '<span class="mg-meta">' + esc(hora(m.recibidoAt)) + '</span></div>';
    var chat = '<a class="btn" href="/chat?phone=' + encodeURIComponent(m.telefono) + '">Abrir su chat</a>';
    if (m.estado === 'pendiente' || m.estado === 'enviando') {
      var esAudio = m.archivo && m.archivo.tipo === 'audio';
      var cuerpo = esAudio ? '' : '<label class="mg-meta" for="mg-t-' + m.id + '">' + (m.archivo ? 'Pie del archivo (puedes cambiarlo o dejarlo vacío)' : 'Mensaje (puedes corregirlo antes de enviarlo)') + '</label><textarea id="mg-t-' + m.id + '" maxlength="4000">' + esc(m.texto || '') + '</textarea>';
      var error = m.ultimoError ? '<p class="mg-error">La última vez no salió: ' + esc(m.ultimoError) + '</p>' : '';
      var ocupado = m.estado === 'enviando' ? '<p class="mg-meta">Alguien lo está enviando ahora mismo.</p>' : '';
      return '<article class="mg-card" data-id="' + m.id + '">' + cab + archivoHtml(m) + cuerpo + error + ocupado +
        '<div class="mg-acciones"><button class="btn primario" type="button" data-accion="enviar"' + (m.estado === 'enviando' ? ' disabled' : '') + '>Enviar al cliente</button>' +
        '<button class="btn" type="button" data-accion="descartar"' + (m.estado === 'enviando' ? ' disabled' : '') + '>Descartar</button>' + chat + '</div></article>';
    }
    var fin = m.estado === 'enviado'
      ? '<p class="mg-meta">Enviado por ' + esc(m.resueltoPor || 'una persona') + ' · ' + esc(hora(m.resueltoAt)) + '</p>' + ((m.textoEnviado || '') !== (m.texto || '') ? '<p class="mg-meta">Se corrigió antes de enviarlo. Salió así:</p><p class="mg-texto">' + esc(m.textoEnviado || '') + '</p>' : '')
      : '<p class="mg-meta">Descartado por ' + esc(m.resueltoPor || 'una persona') + ' · ' + esc(hora(m.resueltoAt)) + '</p>';
    return '<article class="mg-card" data-id="' + m.id + '">' + cab + archivoHtml(m) + (m.texto ? '<p class="mg-texto">' + esc(m.texto) + '</p>' : '') + fin + '<div class="mg-acciones">' + chat + '</div></article>';
  }
  var filtroActivo = true;
  function pintarConteo(c, activo){
    filtroActivo = activo;
    Array.prototype.forEach.call(document.querySelectorAll('[data-n]'), function(el){ el.textContent = String((c && c[el.getAttribute('data-n')]) || 0); });
    $('mg-estado').innerHTML = (activo
      ? '<span class="chip tono-verde">Filtro encendido: lo que GSG manda espera aquí y no sale solo</span>'
      : '<span class="chip tono-ambar">Filtro apagado: lo que GSG manda le llega directo al cliente</span>') +
      '<button class="btn" type="button" id="mg-interruptor" data-solo-admin="1">' + (activo ? 'Apagar el filtro' : 'Encender el filtro') + '</button>';
    var b = $('mg-interruptor');
    if (window.__yo) window.__esAdminMg = window.__yo.rol === 'admin';
    b.hidden = !window.__esAdminMg;
    b.onclick = cambiarFiltro;
  }
  async function cambiarFiltro(){
    var apagar = filtroActivo;
    if (apagar && !confirm('¿Apagar el filtro? Lo que GSG mande le llegará directo al cliente, sin pasar por aquí. (A la clave de GSG hay que darle el permiso «mensajes:enviar» en Claves.)')) return;
    try {
      await api('/admin/entregas/ajustes', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ filtroMensajesGsg: !apagar }) });
      aviso(apagar ? 'Filtro apagado: lo que GSG mande le llegará directo al cliente.' : 'Filtro encendido: lo que GSG mande esperará aquí.');
    } catch (e) { aviso(e.message, true); }
    cargar().catch(function(e){ aviso(e.message, true); });
  }
  document.addEventListener('yo', function(ev){
    window.__esAdminMg = Boolean(ev.detail && ev.detail.rol === 'admin');
    var b = $('mg-interruptor'); if (b) b.hidden = !window.__esAdminMg;
  });
  async function cargar(){
    var d = await api('/admin/gsg/mensajes-retenidos?estado=' + encodeURIComponent(estadoVisto) + '&limite=200');
    pintarConteo(d.conteo, d.activo);
    var lista = d.mensajes;
    if (estadoVisto === 'pendiente') {
      // Lo que alguien esta enviando tambien se ve aqui, para que nadie lo repita.
      try { var envi = await api('/admin/gsg/mensajes-retenidos?estado=enviando&limite=50'); lista = envi.mensajes.concat(lista); } catch (e) {}
      lista.sort(function(a, b){ return a.id - b.id; });
    }
    $('mg-lista').innerHTML = lista.length ? lista.map(tarjeta).join('') : '<div class="mg-vacio">' + (estadoVisto === 'pendiente' ? 'No hay mensajes de GSG por enviar. Cuando GSG mande uno para un cliente, aparecerá aquí.' : 'Aún no hay ninguno.') + '</div>';
  }
  Array.prototype.forEach.call(document.querySelectorAll('.mg-tab'), function(b){
    b.addEventListener('click', function(){
      estadoVisto = b.getAttribute('data-estado');
      Array.prototype.forEach.call(document.querySelectorAll('.mg-tab'), function(x){ x.setAttribute('aria-selected', x === b ? 'true' : 'false'); });
      aviso('');
      cargar().catch(function(e){ aviso(e.message, true); });
    });
  });
  $('mg-lista').addEventListener('click', async function(ev){
    var b = ev.target.closest ? ev.target.closest('button[data-accion]') : null;
    if (!b) return;
    var card = b.closest('.mg-card'); var id = card.getAttribute('data-id');
    var accion = b.getAttribute('data-accion');
    if (accion === 'descartar' && !confirm('¿Descartar este mensaje? No le llegará al cliente.')) return;
    Array.prototype.forEach.call(card.querySelectorAll('button'), function(x){ x.disabled = true; });
    try {
      if (accion === 'enviar') {
        var t = card.querySelector('textarea');
        await api('/admin/gsg/mensajes-retenidos/' + id + '/enviar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(t ? { texto: t.value } : {}) });
        aviso('Enviado al cliente.');
      } else {
        await api('/admin/gsg/mensajes-retenidos/' + id + '/descartar', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
        aviso('Descartado: no le llegará al cliente.');
      }
    } catch (e) {
      aviso(e.message, true);
    }
    cargar().catch(function(e){ aviso(e.message, true); });
  });
  cargar().catch(function(e){ aviso(e.message, true); });
  // Lo nuevo de GSG aparece solo, sin recargar (cada 20 s y al volver a la pestaña).
  setInterval(function(){ if (!document.hidden && !document.activeElement.matches('textarea')) cargar().catch(function(){}); }, 20000);
  document.addEventListener('visibilitychange', function(){ if (!document.hidden) cargar().catch(function(){}); });
})();`;

export function mensajesGsgPage(opts: { nombreNegocio: string }): string {
  return appShell({
    titulo: 'Mensajes de GSG',
    subtitulo: 'Lo que GSG manda para un cliente: revísalo y envíalo tú',
    nombreNegocio: opts.nombreNegocio,
    css: CSS,
    contenido: CONTENIDO,
    script: SCRIPT,
  });
}
