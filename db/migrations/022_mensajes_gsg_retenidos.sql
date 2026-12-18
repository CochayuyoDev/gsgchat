-- Bandeja de mensajes de GSG (pedido del dueño, 11/12).
--
-- GSG ya no le escribe al cliente por su cuenta: lo que manda para el cliente
-- (API 4, o POST /api/v1/mensajes con su clave) se queda aqui y una persona de
-- GSGchat lo revisa y lo envia (o lo descarta). Ver src/db/mensajes-gsg-retenidos.ts.
-- Se puede repetir sin riesgo.

create table if not exists `mensajes_gsg_retenidos` (
  `id` bigint not null auto_increment,
  `ruta` varchar(60) not null,
  `id_externo` varchar(191) null,
  `tracking` varchar(191) null,
  `phone` varchar(40) not null,
  `texto` longtext null,
  `media` longtext null,
  `autor_id` varchar(191) null,
  `autor_nombre` varchar(120) null,
  `autor_rol` varchar(60) null,
  `clave` varchar(120) null,
  `estado` varchar(20) not null default 'pendiente',
  `recibido_at` datetime(3) not null,
  `resuelto_at` datetime(3) null,
  `resuelto_por` varchar(120) null,
  `texto_enviado` longtext null,
  `wamid` varchar(191) null,
  `ultimo_error` text null,
  primary key (`id`),
  unique key `mensajes_gsg_retenidos_id_externo_uq` (`id_externo`),
  key `mensajes_gsg_retenidos_estado_idx` (`estado`, `id`)
) engine=InnoDB default charset=utf8mb4 collate=utf8mb4_bin;
