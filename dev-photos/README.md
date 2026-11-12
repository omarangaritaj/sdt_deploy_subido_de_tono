# dev-photos

Imágenes de prueba para los perfiles y posts seed del entorno de desarrollo, y los scripts que las vuelven a subir si se pierde el volumen `floci_data`.

## Contenido

| Ruta | Qué es |
| --- | --- |
| `men/0..99.jpg`, `women/0..99.jpg` | 200 retratos de `https://randomuser.me/api/portraits/{men,women}/N.jpg` (128 px) para avatares. Son relleno para verificar comportamiento, no fotos con licencia de producción |
| `posts/N.jpg`, `posts/manifest.json` | Imágenes de Wikimedia Commons (categoría de imágenes destacadas, 1080 px de ancho). El manifiesto trae título, autor, licencia, página de origen y dimensiones reales |
| `lib.mjs` | Cliente compartido: CSRF, GraphQL, aceptación legal, consentimiento de moderación, sesión de subida, ticket, subida a `sdt_images` y espera a `published` |
| `upload-photos.mjs` | Sube los retratos y actualiza `profilePhotos` de cada perfil seed |
| `download-post-images.mjs` | Vuelve a descargar las imágenes de posts desde Commons y regenera `posts/manifest.json` |
| `upload-post-images.mjs` | Sube las imágenes de posts como el autor de cada post y escribe `media` en los posts sin imagen |
| `fix-member-avatars.cjs` | Asigna a cada `members[].avatar` una clave de `profilePhotos` del mismo perfil (miembro i recibe la foto i, en círculo). Se ejecuta tras `upload-photos.mjs` |
| `mint-sessions.cjs`, `list-post-authors.cjs`, `attach-post-media.cjs` | Se ejecutan dentro de `sdt_dev_backend` (por `docker exec`): firman la sesión de un usuario seed, listan autores con posts sin imagen y escriben `media` en Mongo |
| `last-run.json`, `last-post-run.json` | Resultado de la última ejecución de cada script |

## Restaurar las imágenes

Con el stack de `docker-compose-dev.yml` arriba (`backend`, `sdt_images`, `floci`):

```bash
node sdt_deploy/dev-photos/upload-photos.mjs
node sdt_deploy/dev-photos/upload-post-images.mjs
```

```bash
docker exec -i -w /home/node/app sdt_dev_backend node - apply < sdt_deploy/dev-photos/fix-member-avatars.cjs
```

Sin `apply` el script solo simula y cuenta los cambios.

Opciones de `upload-photos.mjs`: `--limit=N`, `--email=correo@test.com`. Opciones de `upload-post-images.mjs`: `--limit=N` (primeros N autores), `--email=`. Ambas admiten `--backend=`, `--images=` y `--container=`. Los avatares tardan unos 15 minutos; los posts más.

`upload-post-images.mjs` solo procesa posts sin `media`, así que repetirlo tras un fallo continúa donde se quedó. Para volver a poner imágenes a posts que ya tienen, primero hay que vaciar su `media`.

## Por qué funciona así

- Sube por el mismo camino que la app (consentimiento de moderación, sesión de subida, ticket, `POST /v1/images` en `sdt_images`, espera a `published`), de modo que los `media_assets` y las claves `avatars/...` y `posts/<perfil>/<uuid>.webp` son las que el backend espera.
- `updateOwnProfile` sí acepta `profilePhotos`, pero `updatePost` no acepta `media`. Por eso el adjunto a posts existentes lo escribe `attach-post-media.cjs` directamente en Mongo, solo sobre el campo `media` de posts no borrados y sin imagen. Los assets referenciados sí son reales y pertenecen al autor.
- Los usuarios seed no traen los documentos legales aceptados. El script los acepta con `acceptLegalDocuments` (canal `reacceptance`, `marketing: false`), que deja registros en `consent_records`. Es la única forma de pasar `LegalConsentGuard` sin saltarse el backend.
- La autenticación se simula firmando el access token dentro del contenedor del backend con `JWT_ACCESS_SECRET`; solo sirve contra el entorno de desarrollo local.
- Con la moderación desactivada en dev (`service_config.runtime.moderationEnabled = false` en `sdt_images`) las imágenes pasan directo a `published`. Si se activa, quedarán en `pending_review` y los scripts fallarán.
- Picsum y loremflickr no respondían (522 y 500), por eso las imágenes de posts vienen de la API de Commons, que no necesita clave.
- Hay pocos candidatos `.jpg` en la categoría (44), así que las imágenes se reciclan entre posts: 1 imagen por post, 2 en cada cuarto y 3 en cada noveno.
- Se reintentan los `fetch failed` (conexión cerrada por el otro lado). Si todo el stack está apagado, los scripts fallan sin dejar nada a medias.
- `updateOwnProfile` no permite editar `members[].avatar`, así que `fix-member-avatars.cjs` lo escribe directo en Mongo reutilizando las claves ya publicadas en `profilePhotos`; es idempotente.
