# Vortex + Mercadito

**Plataforma web de gestión, comunicación y comercio electrónico**

Soy **Ian Barron Cruz** y este es uno de los proyectos en los que he trabajado.

Este repositorio reúne dos aplicaciones conectadas: **Vortex**, que funciona como panel de gestión y vendedores, y **Mercadito**, que funciona como tienda para compradores.

## Mi historia con el proyecto

La primera versión de Vortex fue una aplicación de escritorio hecha en Java por un amigo de la preparatoria. Él creó esa primera etapa y quiero reconocer su trabajo: **yo no fui el creador de la versión original**.

Después retomé el proyecto como punto de partida y me enfoqué en mejorarlo y ampliar sus funciones. En la evolución que presento aquí trabajé en la versión web e integré Mercadito, chats, videollamadas, un asistente de IA, gestión de vendedores y sincronización de productos.

Mi objetivo fue pasar de una herramienta de gestión inicial a una plataforma donde un equipo pueda organizar su trabajo, comunicarse y publicar productos para venderlos desde una tienda conectada.

## ¿Qué hace el sistema?

### Vortex: gestión y espacio de trabajo

Vortex es el panel principal para los equipos y vendedores.

- **Usuarios y espacios de trabajo:** cada cuenta puede tener su propio espacio o unirse al de otro equipo mediante un código de invitación. Los datos de cada espacio se aíslan en el servidor.
- **Roles y permisos:** distingue entre administrador global, administrador del espacio y miembros. Las acciones se validan en la API, no solo en la interfaz.
- **Productos e inventario:** permite registrar productos, códigos, existencias, stock mínimo, precios y proveedores.
- **Proveedores:** mantiene información de contacto y permite administrar los registros relacionados.
- **Registro de actividad:** conserva eventos relevantes del trabajo realizado en cada espacio.
- **Chats:** incluye conversaciones directas y grupos, con envío de archivos, imágenes y audio.
- **Videollamadas:** utiliza WebRTC para audio, video y compartir pantalla. Las reuniones son privadas para integrantes del mismo espacio, aceptan hasta cuatro participantes en esta versión y no se graban.
- **Asistente de IA:** se conecta con Ollama para conversar con un modelo local y trabajar con documentos. La disponibilidad depende de que Ollama y un modelo estén instalados y ejecutándose.
- **Panel de vendedores:** permite solicitar acceso, administrar publicaciones, subir imágenes, editar productos y activar o desactivar publicaciones.
- **Cuenta de cobro del vendedor:** admite registrar una CLABE; el dato se cifra en el servidor y la interfaz muestra solo los últimos cuatro dígitos.

### Mercadito: tienda para compradores

Mercadito es la parte pública donde los compradores consultan el catálogo de productos que publican los vendedores desde Vortex.

- Catálogo con fotografías, categorías, precios en pesos mexicanos y existencias.
- Búsqueda, fichas de producto y carrito de compras.
- Cuentas de compradores y seguimiento de pedidos.
- Checkout con tarjeta mediante Stripe, cuando el comercio configura sus credenciales y el webhook.
- Opiniones y calificaciones de una a cinco estrellas después de confirmar la recepción de un pedido.
- Gestión administrativa de disputas y solicitudes de reembolso.

Mercadito no recibe ni almacena números de tarjeta. El flujo de pago se realiza mediante Stripe Checkout.

## Cómo se conectan Vortex y Mercadito

Vortex es la fuente principal del catálogo y Mercadito es la tienda de compradores.

1. Un vendedor solicita acceso y un administrador lo aprueba desde Vortex.
2. El vendedor crea o modifica una publicación en **Vortex → Vendedores**.
3. El backend de Vortex envía los datos del producto al endpoint privado de Mercadito.
4. Mercadito valida la firma y actualiza el producto existente o crea uno nuevo.
5. Los cambios de precio, descripción, fotografía, existencias y estado se reflejan en la tienda.
6. Si una publicación se desactiva en Vortex, deja de estar disponible en Mercadito; al reactivarla puede volver a mostrarse.

La sincronización usa **HMAC-SHA256**, una marca de tiempo y un nonce para limitar la reutilización de solicitudes. El identificador del espacio de trabajo y del producto permite actualizar la misma publicación sin crear duplicados.

Vortex también puede iniciar sesión en Mercadito mediante un ticket SSO firmado, de corta duración y de un solo uso.

### Diagrama general

```mermaid
flowchart TD
    Vendedor["Vendedor"] --> VortexUI["Vortex · React y Vite"]
    VortexUI --> VortexAPI["API de Vortex · Node.js"]
    VortexAPI --> VortexDB[("SQLite de Vortex")]
    VortexAPI -->|"Catálogo firmado HMAC"| MercaditoAPI["Mercadito · Flask"]
    Comprador["Comprador"] --> TiendaUI["Tienda Mercadito"]
    TiendaUI --> MercaditoAPI
    MercaditoAPI --> MercaditoDB[("SQLite de Mercadito")]
    MercaditoAPI --> Stripe["Stripe Checkout y webhook"]
    VortexAPI --> Ollama["Ollama · modelo local"]
    VortexUI <-->|"Señalización API + WebRTC"| Participantes["Navegadores de la reunión"]
```

## Tecnologías

| Área | Tecnologías |
|---|---|
| Interfaz de Vortex | React 18, Vite 6, JavaScript y CSS |
| API de Vortex | Node.js, API HTTP y `better-sqlite3` |
| Datos de Vortex | SQLite |
| Tienda Mercadito | Python, Flask, Jinja y SQLite |
| Videollamadas | WebRTC, STUN y TURN opcional |
| Asistente | Ollama y modelos locales |
| Pagos | Stripe Checkout y webhooks firmados |
| Exposición de pruebas | Cloudflare Quick Tunnel |

## Estructura del repositorio

```text
.
├── VORTEX_WEB/
│   ├── src/                 # Interfaz React
│   ├── server/              # API, autenticación y SQLite
│   ├── scripts/             # Arranque, respaldo y verificación de BD
│   ├── package.json
│   └── .env.example
├── tienda/
│   ├── app.py               # Aplicación Flask de Mercadito
│   ├── templates/           # Páginas de la tienda
│   ├── static/              # CSS e imágenes
│   ├── requirements.txt
│   └── .env.example
├── tests/                   # Pruebas de integración de la API Vortex
├── INICIAR_TODO.sh          # Arranque de las apps y túneles
├── CONFIGURAR_STRIPE.sh
├── CONFIGURAR_TURN.sh
├── CONFIGURAR_TIENDA_PUBLICA.sh
└── README.md
```

## Requisitos

- Node.js **20.19 o superior** y npm.
- Python **3.10 o superior**.
- `cloudflared` si se quiere publicar con Cloudflare Quick Tunnel.
- Ollama y un modelo descargado para usar el asistente de IA.
- Una cuenta de Stripe y sus claves de prueba para probar pagos.
- Un servicio TURN opcional para mejorar las llamadas entre redes distintas.

## Instalación en Parrot OS o Linux

Clona el repositorio y entra a la carpeta:

```bash
git clone https://github.com/TU-USUARIO/vortex-mercadito.git
cd vortex-mercadito
```

### 1. Instala las dependencias de Vortex

```bash
cd VORTEX_WEB
npm ci
cd ..
```

### 2. Prepara Mercadito

```bash
cd tienda
python3 -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
deactivate
cd ..
```

### 3. Genera los secretos locales

Los secretos se guardan fuera del repositorio, en `~/.config/mercadito-vortex/env.sh`.

```bash
mkdir -p ~/.config/mercadito-vortex

VORTEX_KEY="$(node -e "process.stdout.write(require('node:crypto').randomBytes(32).toString('base64'))")"
FLASK_KEY="$(python3 -c "import secrets; print(secrets.token_urlsafe(48))")"
SHARED_SECRET="$(python3 -c "import secrets; print(secrets.token_urlsafe(48))")"

cat > ~/.config/mercadito-vortex/env.sh <<EOF
export VORTEX_DATA_KEY='$VORTEX_KEY'
export SECRET_KEY='$FLASK_KEY'
export VORTEX_SHOP_SSO_SECRET='$SHARED_SECRET'
export VORTEX_SHOP_SSO_URL='http://127.0.0.1:5000/sso/vortex'
export VORTEX_SHOP_SYNC_URL='http://127.0.0.1:5000/api/integrations/vortex/products'
EOF

chmod 600 ~/.config/mercadito-vortex/env.sh
```

Conserva una copia segura de `VORTEX_DATA_KEY`. Si se pierde, no se podrán descifrar los campos del marketplace guardados con esa clave. No subas el archivo `env.sh` a GitHub ni compartas sus valores.

### 4. Inicia las dos aplicaciones manualmente

En una terminal, inicia Vortex. `run-production.sh` compila la interfaz antes de arrancar la API y el servidor web:

```bash
source ~/.config/mercadito-vortex/env.sh
cd VORTEX_WEB
bash scripts/run-production.sh
```

En otra terminal, inicia Mercadito:

```bash
source ~/.config/mercadito-vortex/env.sh
cd tienda
source .venv/bin/activate
python3 app.py
```

Direcciones locales predeterminadas:

- Vortex: `http://127.0.0.1:4173`
- API Vortex: `http://127.0.0.1:3001`
- Mercadito: `http://127.0.0.1:5000`

### 5. Publica las aplicaciones con Cloudflare Quick Tunnel

Para pruebas desde Internet, instala `cloudflared` y configura el archivo de secretos. Después de instalar las dependencias y preparar el entorno, puedes ejecutar desde la raíz:

```bash
bash INICIAR_TODO.sh
```

El script inicia Mercadito, Vortex y sus túneles, y muestra las dos direcciones HTTPS temporales. No hace falta abrir puertos entrantes en el router ni comprar un dominio para probarlo.

Las direcciones Quick Tunnel cambian cuando se crean túneles nuevos. La laptop debe permanecer encendida y conectada a Internet mientras se use la demo. No uses Quick Tunnel como sustituto de una configuración de producción.

## Configuración opcional

### Pagos de prueba

Ejecuta:

```bash
bash CONFIGURAR_STRIPE.sh
```

Introduce las claves de prueba de Stripe. Para confirmar pagos, también se necesita configurar el webhook correspondiente. No uses claves de producción en una demo ni subas claves al repositorio.

**La distribución automática de los cobros a las cuentas de cada vendedor no está implementada.** El checkout cobra a la cuenta Stripe configurada para el comercio; la liquidación a vendedores requiere una integración adicional para marketplace.

### Videollamadas desde redes distintas

Las llamadas usan STUN por defecto. En algunas redes móviles o con NAT estricto, una conexión directa puede fallar. En ese caso se necesita configurar un servidor TURN:

```bash
bash CONFIGURAR_TURN.sh
```

Las credenciales TURN se guardan en el archivo local de secretos. No las publiques.

## Verificación y pruebas

Comprueba que la base de Vortex tenga el esquema principal y las tablas de videollamadas:

```bash
cd VORTEX_WEB
source ~/.config/mercadito-vortex/env.sh
npm run db:verify
```

Ejecuta las pruebas de integración desde la raíz del repositorio:

```bash
cd ..
bash tests/run.sh
```

Las pruebas incluidas cubren operaciones de API como aislamiento entre espacios de trabajo, permisos de vendedores, configuración de cuenta de cobro y señalización de videollamadas. No sustituyen las pruebas manuales de navegador, pagos con Stripe ni llamadas reales entre dispositivos.

## Seguridad y límites conocidos

- Las contraseñas se almacenan como hashes PBKDF2 con sal; las sesiones usan cookies protegidas por el servidor.
- La sincronización Vortex–Mercadito y el SSO usan firmas HMAC.
- Los campos del módulo de vendedores y la CLABE registrada se cifran con AES-256-GCM mediante `VORTEX_DATA_KEY`.
- **No toda la base SQLite está cifrada.** Los módulos históricos de usuarios, inventario, proveedores, mensajes y actividad no quedan cifrados automáticamente por `VORTEX_DATA_KEY`. Para alojar datos reales se recomienda cifrado de disco, respaldos protegidos, TLS y una revisión de seguridad.
- Los puertos de la API no deben exponerse directamente a Internet. En las pruebas con Cloudflare, el tráfico público entra por el túnel.
- Las videollamadas son P2P en malla, están limitadas a cuatro participantes y no se graban. Un servidor TURN puede ser necesario según la red.
- El asistente necesita Ollama en ejecución y un modelo local instalado.
- La pestaña de ventas de Vortex todavía no recibe automáticamente todos los pedidos de Mercadito.
- Los reembolsos y pagos reales dependen de las credenciales y webhooks de Stripe configurados por el comercio.
- La aplicación requiere más pruebas de carga, revisión de seguridad y validación de despliegue antes de considerarse lista para producción.

## Capturas para mi portafolio

Quiero agregar capturas reales de la aplicación usando datos ficticios. Cuando las prepare, las colocaré en `assets/screenshots/` y actualizaré esta sección con imágenes de:

- Inicio e inventario de Vortex.
- Usuarios y espacios de trabajo.
- Chats y videollamadas.
- Asistente de IA.
- Panel de vendedores.
- Catálogo y ficha de producto de Mercadito.

No incluyo capturas con usuarios reales, mensajes privados, códigos de invitación, claves ni datos de compradores.

## Créditos

La aplicación inicial de escritorio en Java fue creada por un amigo mío de la preparatoria. Le doy crédito por esa primera etapa. Este repositorio documenta la evolución posterior en la que trabajé, con los módulos web, Mercadito, comunicación, IA y funciones para vendedores.

**Autor de esta evolución:** Ian Barron Cruz.


## Licencia

No he incluido una licencia de código abierto en esta versión. La primera etapa de Vortex fue creada por un amigo y prefiero acordar con él los permisos de reutilización y distribución antes de declarar una licencia para el proyecto completo.
