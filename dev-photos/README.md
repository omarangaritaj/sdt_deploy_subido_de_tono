# dev-photos

Imágenes de prueba para los perfiles y posts seed del entorno de desarrollo, y los scripts que las vuelven a subir si se pierde el volumen `floci_data`.

## Contenido

| Ruta | Qué es |
| --- | --- |
| `men/0..99.jpg`, `women/0..99.jpg` | 200 retratos de `https://randomuser.me/api/portraits/{men,women}/N.jpg` (128 px). Se usan como foto principal (`isProfile`) y como avatar de integrantes. Son relleno para verificar comportamiento, no fotos con licencia de producción |
| `gallery/N.jpg`, `gallery/manifest.json` | Imágenes de Wikimedia Commons con licencia libre (playas, atardeceres, comida, restaurantes, hoteles, ciudades, fuegos artificiales), 1080 px de ancho, para el resto de fotos públicas y privadas. El manifiesto trae título, categoría, autor, licencia, página de origen y dimensiones reales |
| `posts/N.jpg`, `posts/manifest.json` | Imágenes de Wikimedia Commons (categoría de imágenes destacadas, 1080 px de ancho) para los posts |
| `lib.mjs` | Cliente compartido: CSRF, GraphQL, aceptación legal, consentimiento de moderación, sesión de subida, ticket, subida a `sdt_images` y espera a `published` |
| `download-post-images.mjs` | Descarga imágenes de Commons y escribe el manifiesto. Sirve para `posts/` y para `gallery/` (ver opciones abajo) |
| `upload-photos.mjs` | Sube imágenes reales como dueño de cada foto seed y reemplaza las claves placeholder de `photos` y de `members[].avatar` |
| `upload-post-images.mjs` | Sube las imágenes de posts como el autor de cada post y escribe `media` en los posts sin imagen |
| `mint-sessions.cjs`, `list-placeholder-photos.cjs`, `apply-photo-keys.cjs`, `list-post-authors.cjs`, `attach-post-media.cjs` | Se ejecutan dentro de `sdt_dev_backend` (por `docker exec`): firman la sesión de un usuario seed, listan lo que aún tiene claves placeholder, escriben las claves reales en Mongo y adjuntan medios a posts |
| `last-run.json`, `last-post-run.json` | Resultado de la última ejecución de cada script (no se versionan) |

## Restaurar las imágenes tras sembrar de nuevo

Con el stack de `docker-compose-dev.yml` arriba (`backend`, `sdt_images`, `floci`) y la base ya sembrada (la semilla escribe `photos`, `photo_likes`, `photo_comments` y los `media_assets` placeholder):

```bash
node sdt_deploy/dev-photos/upload-photos.mjs
node sdt_deploy/dev-photos/upload-photos.mjs --apply
node sdt_deploy/dev-photos/upload-post-images.mjs
```

1. El primer comando simula: cuenta los perfiles, fotos y avatares de integrantes que todavía tienen clave placeholder (`.png`) y no sube nada.
2. `--apply` sube y reemplaza. Para cada foto seed con clave `.png` sube una imagen real **como su dueño** con prefijo `photos` y espera a `published`. La foto `isProfile` recibe un retrato de `men/` o `women/` según el género del primer integrante; el resto recibe imágenes de `gallery/`. Después reemplaza `media.key` en Mongo (conserva `_id`, «me gusta», comentarios y banderas), actualiza `profile.avatarKey` si apuntaba a la clave vieja y borra el `media_assets` placeholder huérfano. Cada integrante con `avatar` placeholder recibe un retrato subido con prefijo `avatars`.
3. `upload-post-images.mjs` rellena los posts sin imagen.

Se puede repetir en cualquier momento: solo toca fotos cuya clave sigue siendo `.png`, así que continúa donde se quedó tras un fallo.

Opciones de `upload-photos.mjs`: `--apply`, `--limit=N` (primeros N perfiles), `--email=correo@test.com`. Opciones de `upload-post-images.mjs`: `--limit=N` (primeros N autores), `--email=`. Ambos admiten `--backend=`, `--images=` y `--container=`. Los avatares y fotos tardan varios minutos; los posts más.

`upload-post-images.mjs` solo procesa posts sin `media`, así que repetirlo tras un fallo continúa donde se quedó. Para volver a poner imágenes a posts que ya tienen, primero hay que vaciar su `media`.

## Descargar imágenes de Commons

`download-post-images.mjs` acepta:

| Opción | Efecto |
| --- | --- |
| `--out=carpeta` | Carpeta de salida dentro de `dev-photos/` (por defecto `posts`). Se vacía antes de escribir, pero solo después de listar los candidatos |
| `--category=Category:...` | Categoría de Commons. Se puede repetir; las imágenes se reparten por turnos entre categorías. Por defecto, imágenes destacadas |
| `--count=N` | Cantidad de imágenes (por defecto 120) |
| `--width=N` | Ancho de la miniatura (por defecto 1080) |
| `--seed=N` | Semilla del orden aleatorio de candidatas |

Ejemplo (galería):

```bash
node sdt_deploy/dev-photos/download-post-images.mjs --out=gallery --count=150 \
  "--category=Category:Quality images of beaches" "--category=Category:Quality images of food"
```

Filtros de seguridad: solo `.jpg`; se descartan archivos cuyo título, categorías o descripción contengan términos explícitos o de menores (`nude`, `bikini`, `child`, `girl`, `school`, etc.). Las categorías elegidas son lugares, comida y paisajes, sin categorías de personas. Hace una pausa entre peticiones y respeta `Retry-After` ante un 429; usa un user-agent genérico y no necesita clave.

## Por qué funciona así

- Sube por el mismo camino que la app (consentimiento de moderación, sesión de subida, ticket, `POST /v1/images` en `sdt_images`, espera a `published`), de modo que los `media_assets` y las claves `photos/<perfil>/<uuid>.webp` y `avatars/<perfil>/<uuid>.webp` son las que el backend espera. El dueño del asset es el perfil que sube, y `/media/urls` exige que coincida con el dueño de la foto.
- Las fotos viven en la colección `photos` y `registerPhoto` crearía una foto nueva, no reemplazaría la seed. Por eso la clave se reemplaza directamente en Mongo con `apply-photo-keys.cjs`, solo en `photos` del dueño con la clave placeholder, y se mantiene todo lo demás.
- `members[].avatar` usa el prefijo `avatars` (imagen cuadrada de 128 y 256 px, visible para cualquiera). No se apunta a la clave de una foto de `photos`: la visibilidad de esa clave depende de `isPrivate` y borrar la foto borra su medio, lo que dejaría roto el avatar. `updateOwnProfile` tampoco permite editar `members[].avatar`, así que también se escribe en Mongo.
- Un perfil sin ninguna foto principal válida no tiene `avatarKey`; el script solo lo rellena si estaba vacío y la foto reemplazada es `isProfile`.
- `updatePost` no acepta `media`; el adjunto a posts existentes lo escribe `attach-post-media.cjs` directamente en Mongo, solo sobre el campo `media` de posts no borrados y sin imagen.
- Los usuarios seed pueden no traer los documentos legales aceptados. El script los acepta con `acceptLegalDocuments` (canal `reacceptance`, `marketing: false`) solo si quedan pendientes, lo que deja registros en `consent_records`. Es la única forma de pasar `LegalConsentGuard` sin saltarse el backend.
- La autenticación se simula firmando el access token dentro del contenedor del backend con `JWT_ACCESS_SECRET`; solo sirve contra el entorno de desarrollo local.
- Con la moderación desactivada en dev (`service_config.runtime.moderationEnabled = false` en `sdt_images`) las imágenes pasan directo a `published`. Si se activa, quedarán en `pending_review` y los scripts fallarán.
- Los límites `maxPublicPhotos` y `maxPrivatePhotos` no importan aquí: no se registran fotos nuevas, solo se reemplazan claves.
- Se reintentan los `fetch failed` (conexión cerrada por el otro lado). Si algo falla a mitad de un perfil, las claves ya subidas se aplican antes de reportar el error.
- Picsum y loremflickr no respondían (522 y 500), por eso las imágenes de posts y galería vienen de la API de Commons.
- En posts hay pocos candidatos `.jpg` (44), así que las imágenes se reciclan: 1 imagen por post, 2 en cada cuarto y 3 en cada noveno.
