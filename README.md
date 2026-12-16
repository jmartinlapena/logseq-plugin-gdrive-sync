# Logseq ↔ Google Drive Sync (Windows)

Plugin de **Logseq Desktop (Windows)** para sincronizar de forma bidireccional un grafo basado en archivos directamente con **Google Drive**, diseñado para trabajar junto con una app open source de sincronización de carpetas en Android.

```text
Logseq Windows + plugin ↔ carpeta de Google Drive ↔ app de sincronización Android ↔ carpeta local Logseq Android
```

## Arquitectura implementada

- **`src/main.tsx`**: registro de comandos, icono en la barra de herramientas, esquema de ajustes y disparadores heredados de Git Sync (manual, inicio, foco, cambio de grafo, inactividad tras cambios, periódico e intento al ocultar ventana). Al cambiar de grafo cancela/espera la sesión anterior antes de activar la nueva.
- **`src/auth/oauthManager.ts` (`OAuthManager`)**: OAuth 2.0 Authorization Code con **PKCE (`S256`)** y validación estricta de `state`. Sin secretos embebidos. Tokens y credenciales guardados en IndexedDB **fuera del grafo**. Empieza con el permiso mínimo `drive.file`.
- **`src/adapters/driveAdapter.ts` (`DriveAdapter`)**: vinculación por **ID de carpeta** (no por nombre), recorrido recursivo paginado, subida multipart y resumable (>4 MB), re-comprobación de versión antes de sobrescribir, detección de nombres duplicados y colisiones de mayúsculas/minúsculas para Windows, y borrado seguro a papelera.
- **`src/adapters/graphAdapter.ts` (`GraphAdapter`)**: acceso a la carpeta real del grafo mediante File System Access API (`showDirectoryPicker`) con escrituras atómicas (`createWritable`), exclusión automática de `.git`, `.logseq`, `logseq/bak`, cachés y credenciales, refresco de Logseq y sonda de diagnóstico de Fase 1.
- **`src/sync/syncEngine.ts` (`SyncEngine`) y `src/sync/syncState.ts` (`SyncStateStore`)**:
  - **Primera vinculación**: muestra un resumen antes de aplicar cambios; los archivos idénticos forman la base común y las diferencias se marcan como conflicto (nunca elige por fecha).
  - **Sincronizaciones posteriores**: reconciliación a 3 vías (local vs remoto vs base común); si ambos editan distinto conserva ambas versiones con copia `(conflicto Drive ...)` y registra el conflicto.
  - **Resiliencia**: checkpoint por archivo confirmado para reanudar sin duplicados; un listado incompleto nunca se interpreta como borrado.
- **`src/sync/syncCoordinator.ts` (`SyncCoordinator`)**: exclusión mutua por grafo, agrupación de eventos y supresión temporal para evitar que las propias escrituras del plugin disparen bucles.

## Instalación y compilación

```bash
npm install
npm test
npm run build
```

Para cargarlo en Logseq Desktop (Windows):
1. Activa **Modo desarrollador** en Ajustes de Logseq → Avanzado.
2. Ve a **Plugins → Cargar plugin sin empaquetar** y selecciona la carpeta raíz de este proyecto (`logseq-plugin-gdrive-sync`).

## Configuración de Google Cloud OAuth (sin servidor intermedio)

1. Crea un proyecto en Google Cloud Console y habilita la **Google Drive API**.
2. Configura la pantalla de consentimiento OAuth (añade tu correo como usuario de prueba si está en modo *Testing*).
3. Crea credenciales de tipo **Aplicación de escritorio (Desktop app)**.
4. En el panel del plugin dentro de Logseq, introduce tu **Client ID** (y **Client Secret** si es cliente Desktop), mantén el permiso inicial `drive.file` y pulsa **Conectar Google**.
5. Tras aceptar en el navegador, copia la URL completa de redirección (`http://127.0.0.1:53682/callback?state=...&code=...`) y pégala en el plugin para validar `state` y completar la autorización.

## Orden de validación recomendado (antes de usar tu grafo real)

1. **Fase 1 (Acceso al grafo en Windows)**: autoriza un grafo de prueba y ejecuta **Diagnóstico → Probar acceso al grafo** para verificar escritura/lectura de Markdown + adjunto PNG y refresco en Logseq.
2. **Fase 2 (Permiso `drive.file` + Android)**: vincula una carpeta de prueba en Drive, crea una nota y un adjunto **desde cero en Android**, sincroniza con tu app móvil y ejecuta **Diagnóstico → Comprobar archivos visibles en Drive**. Si `drive.file` no muestra archivos creados fuera del plugin, evalúa cambiar el permiso a `drive` antes de continuar.
3. **Fase 3 (Sincronización manual)**: realiza la primera vinculación revisando el resumen y prueba edición simultánea sin conexión en Windows y Android en ambos órdenes de llegada.
4. **Fase 4 (Disparadores automáticos)**: activa los disparadores de inicio/foco/cambios/periódico en Ajustes del plugin una vez validado todo lo anterior.
