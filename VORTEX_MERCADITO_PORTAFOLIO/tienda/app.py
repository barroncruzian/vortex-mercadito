import json
import base64
import binascii
import hashlib
import hmac
import math
import os
import re
import sqlite3
import time
import urllib.request
import urllib.parse
import uuid
from functools import wraps

from flask import (Flask, render_template, request, redirect, url_for,
                   session, flash, g, abort)
from werkzeug.security import generate_password_hash, check_password_hash

BASE = os.path.dirname(os.path.abspath(__file__))
DB = os.path.join(BASE, "tienda.db")
UPLOADS = os.path.join(BASE, "static", "uploads")
EXTENSIONES = {"png", "jpg", "jpeg", "gif", "webp"}

# Todos los precios y pedidos nuevos se manejan en pesos mexicanos.
MONEDA = "MXN"
MXN_POR_USDT_MIGRACION = os.environ.get("MERCADITO_USDT_MXN_RATE", "19.6598")
STRIPE_SECRET_KEY = os.environ.get("STRIPE_SECRET_KEY", "").strip()
STRIPE_WEBHOOK_SECRET = os.environ.get("STRIPE_WEBHOOK_SECRET", "").strip()
PUBLIC_BASE_URL = os.environ.get("PUBLIC_BASE_URL", "").strip().rstrip("/")
STRIPE_API_BASE = "https://api.stripe.com/v1"

# Plazos de envío, seguimiento y confirmación de los pedidos.
DIAS_ENVIO = int(os.environ.get("ESCROW_DIAS_ENVIO", "7"))          # plazo del vendedor para enviar
DIAS_CONFIRMAR = int(os.environ.get("ESCROW_DIAS_CONFIRMAR", "7"))  # plazo del comprador tras el envío
ESTADOS = {
    "pendiente_pago": "Pendiente de pago con tarjeta",
    "revision_pago": "Pago en revisión · contacta al administrador",
    "pago_anterior": "Pedido anterior al pago con tarjeta · consulta al administrador",
    "pagado": "Pago con tarjeta confirmado · esperando envío",
    "enviado": "Enviado · confirma al recibir",
    "disputa": "En disputa · lo revisa un administrador",
    "reembolso_requerido": "Requiere reembolso · lo revisa un administrador",
    "reembolso_pendiente": "Reembolso en proceso con el banco",
    "reembolso_fallido": "No se pudo completar el reembolso · contacta al administrador",
    "liberado": "Entrega confirmada",
    "reembolsado": "Reembolso confirmado",
    "cancelado": "Pago no completado",
}
TEL_RE = re.compile(r"^[0-9+()\-\s]{7,20}$")
LIM_ENVIO = {"nombre": 100, "telefono": 20, "direccion": 200,
             "ciudad": 100, "notas": 300}

app = Flask(__name__)
app.config["SECRET_KEY"] = os.environ.get("SECRET_KEY", "")
if len(app.config["SECRET_KEY"]) < 32:
    raise RuntimeError("Configura SECRET_KEY con al menos 32 caracteres aleatorios antes de iniciar Tienda Flask.")
app.config.update(SESSION_COOKIE_HTTPONLY=True, SESSION_COOKIE_SAMESITE="Lax",
                  SESSION_COOKIE_SECURE=os.environ.get("SESSION_COOKIE_SECURE", "0") == "1",
                  PERMANENT_SESSION_LIFETIME=3600)
VORTEX_SSO_SECRET = os.environ.get("VORTEX_SHOP_SSO_SECRET", "")
VORTEX_API_URL = os.environ.get("VORTEX_API_URL", "http://127.0.0.1:3001").rstrip("/")
app.config["MAX_CONTENT_LENGTH"] = 16 * 1024 * 1024  # 16 MB por envío

SCHEMA = """
CREATE TABLE IF NOT EXISTS users (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    nombre TEXT NOT NULL,
    email TEXT NOT NULL UNIQUE,
    password TEXT NOT NULL,
    es_vendedor INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS products (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    vendedor_id INTEGER NOT NULL REFERENCES users(id),
    titulo TEXT NOT NULL,
    descripcion TEXT NOT NULL,
    precio REAL NOT NULL,
    categoria TEXT NOT NULL,
    vendido INTEGER NOT NULL DEFAULT 0,
    creado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    stock INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS images (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    archivo TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS orders (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id),
    comprador_id INTEGER NOT NULL REFERENCES users(id),
    creado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP,
    precio REAL NOT NULL DEFAULT 0,
    tx TEXT NOT NULL DEFAULT '',
    cantidad INTEGER NOT NULL DEFAULT 1,
    env_nombre TEXT NOT NULL DEFAULT '',
    env_telefono TEXT NOT NULL DEFAULT '',
    env_direccion TEXT NOT NULL DEFAULT '',
    env_ciudad TEXT NOT NULL DEFAULT '',
    env_notas TEXT NOT NULL DEFAULT '',
    moneda TEXT NOT NULL DEFAULT 'MXN',
    monto_pagado REAL NOT NULL DEFAULT 0,
    payment_ref TEXT NOT NULL DEFAULT '',
    checkout_session_id TEXT NOT NULL DEFAULT '',
    payment_intent_id TEXT NOT NULL DEFAULT '',
    stripe_refund_id TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS product_reviews (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    product_id INTEGER NOT NULL REFERENCES products(id) ON DELETE CASCADE,
    order_id INTEGER NOT NULL UNIQUE REFERENCES orders(id) ON DELETE CASCADE,
    comprador_id INTEGER NOT NULL REFERENCES users(id),
    calificacion INTEGER NOT NULL CHECK (calificacion BETWEEN 1 AND 5),
    comentario TEXT NOT NULL DEFAULT '',
    creado TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_product_reviews_product
    ON product_reviews(product_id, creado DESC);
"""

# Columnas nuevas para bases de datos creadas con versiones anteriores
EXTRA = {
    "users": [("es_admin", "INTEGER NOT NULL DEFAULT 0")],
    "orders": [("precio", "REAL NOT NULL DEFAULT 0"),
               ("tx", "TEXT NOT NULL DEFAULT ''"),
               ("cantidad", "INTEGER NOT NULL DEFAULT 1"),
               ("env_nombre", "TEXT NOT NULL DEFAULT ''"),
               ("env_telefono", "TEXT NOT NULL DEFAULT ''"),
               ("env_direccion", "TEXT NOT NULL DEFAULT ''"),
               ("env_ciudad", "TEXT NOT NULL DEFAULT ''"),
               ("env_notas", "TEXT NOT NULL DEFAULT ''"),
               ("moneda", "TEXT NOT NULL DEFAULT 'MXN'"),
               ("monto_pagado", "REAL NOT NULL DEFAULT 0"),
               ("payment_ref", "TEXT NOT NULL DEFAULT ''"),
               ("checkout_session_id", "TEXT NOT NULL DEFAULT ''"),
               ("payment_intent_id", "TEXT NOT NULL DEFAULT ''"),
               ("stripe_refund_id", "TEXT NOT NULL DEFAULT ''"),
               ("estado", "TEXT NOT NULL DEFAULT 'liberado'"),
               ("creado_ts", "INTEGER NOT NULL DEFAULT 0"),
               ("enviado_ts", "INTEGER NOT NULL DEFAULT 0"),
               ("limite_ts", "INTEGER NOT NULL DEFAULT 0"),
               ("guia", "TEXT NOT NULL DEFAULT ''"),
               ("motivo_disputa", "TEXT NOT NULL DEFAULT ''")],
    "products": [("stock", "INTEGER NOT NULL DEFAULT 1"),
                 ("activo", "INTEGER NOT NULL DEFAULT 1"),
                 ("vortex_workspace_id", "INTEGER"),
                 ("vortex_product_id", "INTEGER"),
                 ("vortex_seller_id", "INTEGER")],
}
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA foreign_keys = ON")
    return g.db


@app.teardown_appcontext
def close_db(_):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def init_db():
    os.makedirs(UPLOADS, exist_ok=True)
    con = sqlite3.connect(DB)
    con.executescript(SCHEMA)
    con.execute("CREATE TABLE IF NOT EXISTS vortex_sso_nonces (jti TEXT PRIMARY KEY, expires INTEGER NOT NULL, consumed INTEGER NOT NULL DEFAULT 0)")
    con.execute("CREATE TABLE IF NOT EXISTS vortex_product_nonces (nonce TEXT PRIMARY KEY, expires INTEGER NOT NULL)")
    con.execute("CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
    con.execute("CREATE TABLE IF NOT EXISTS stripe_events (event_id TEXT PRIMARY KEY, processed_ts INTEGER NOT NULL)")
    con.execute("DELETE FROM vortex_sso_nonces WHERE expires < ?", (int(time.time()) - 86400,))
    for tabla, cols in EXTRA.items():
        existentes = {r[1] for r in con.execute(f"PRAGMA table_info({tabla})")}
        for nombre, definicion in cols:
            if nombre not in existentes:
                con.execute(f"ALTER TABLE {tabla} ADD COLUMN {nombre} {definicion}")
                if (tabla, nombre) == ("products", "stock"):
                    # productos ya vendidos en la versión anterior: sin stock
                    con.execute("UPDATE products SET stock = 0 WHERE vendido = 1")
    # Limpia las antiguas direcciones públicas guardadas por versiones cripto.
    columnas_usuario = {r[1] for r in con.execute("PRAGMA table_info(users)")}
    for columna in ("wallet", "wallet_btc", "wallet_eth"):
        if columna in columnas_usuario:
            con.execute(f"UPDATE users SET {columna} = ''")
    if "saldo" in columnas_usuario:
        con.execute("UPDATE users SET saldo = 0")
    con.execute("DROP TABLE IF EXISTS saldos")
    con.execute("DROP TABLE IF EXISTS movimientos")
    # Conversión de una sola vez: los precios publicados en versiones anteriores
    # estaban expresados en USDT (aproximadamente USD). Los pedidos antiguos
    # usan el precio equivalente en USDT, no el saldo cripto elegido al pagar.
    migracion = con.execute(
        "SELECT value FROM app_settings WHERE key = 'precios_mxn_v1'"
    ).fetchone()
    if migracion is None:
        try:
            tasa_mxn = float(MXN_POR_USDT_MIGRACION)
        except (TypeError, ValueError):
            tasa_mxn = 19.6598
        if not math.isfinite(tasa_mxn) or tasa_mxn <= 0:
            tasa_mxn = 19.6598
        con.execute("UPDATE products SET precio = ROUND(precio * ?, 2)", (tasa_mxn,))
        con.execute(
            "UPDATE orders SET precio = ROUND(precio * ?, 2), "
            "monto_pagado = ROUND(CASE WHEN precio > 0 THEN precio ELSE "
            "(SELECT p.precio FROM products p WHERE p.id = orders.product_id) * cantidad END * ?, 2), "
            "moneda = 'MXN'",
            (tasa_mxn, tasa_mxn))
        # No presentar órdenes del sistema de saldo simulado como cobros de tarjeta.
        con.execute(
            "UPDATE orders SET estado = 'pago_anterior' "
            "WHERE COALESCE(payment_ref, '') = '' "
            "AND estado IN ('pagado','enviado','disputa','reembolso_requerido','reembolso_pendiente','reembolso_fallido','reembolsado')")
        con.execute("INSERT INTO app_settings (key, value) VALUES ('precios_mxn_v1', ?)",
                    (str(tasa_mxn),))
    con.execute("CREATE UNIQUE INDEX IF NOT EXISTS uq_products_vortex_link "
                "ON products(vortex_workspace_id, vortex_product_id) "
                "WHERE vortex_product_id IS NOT NULL")
    con.execute("CREATE INDEX IF NOT EXISTS idx_products_active_stock ON products(activo, stock)")
    con.execute("DELETE FROM vortex_product_nonces WHERE expires < ?", (int(time.time()) - 86400,))
    con.execute("CREATE INDEX IF NOT EXISTS idx_orders_payment_ref ON orders(payment_ref)")
    con.commit()
    con.close()
def nuevo_tx():
    return "md_" + uuid.uuid4().hex


def stripe_api(method, path, form=None, idempotency_key=None):
    """Llama a Stripe desde el servidor. Nunca recibe ni almacena números de tarjeta."""
    if not STRIPE_SECRET_KEY:
        raise RuntimeError("Falta configurar STRIPE_SECRET_KEY en el servidor.")
    url = STRIPE_API_BASE + path
    data = None
    headers = {"Authorization": "Bearer " + STRIPE_SECRET_KEY,
               "User-Agent": "Mercadito/1.0"}
    if form is not None:
        data = urllib.parse.urlencode(form).encode("utf-8")
        headers["Content-Type"] = "application/x-www-form-urlencoded"
    if idempotency_key:
        headers["Idempotency-Key"] = idempotency_key
    req = urllib.request.Request(url, data=data, headers=headers, method=method.upper())
    try:
        with urllib.request.urlopen(req, timeout=20) as response:
            raw = response.read().decode("utf-8")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")
        try:
            detail = json.loads(detail).get("error", {}).get("message", detail)
        except (ValueError, AttributeError):
            pass
        raise RuntimeError("Stripe rechazó la solicitud: " + str(detail)[:300]) from exc
    except (urllib.error.URLError, TimeoutError) as exc:
        raise RuntimeError("No se pudo conectar con el servicio de pagos. Inténtalo de nuevo.") from exc
    try:
        return json.loads(raw)
    except json.JSONDecodeError as exc:
        raise RuntimeError("Stripe devolvió una respuesta no válida.") from exc


def verificar_firma_stripe(payload, header):
    if not STRIPE_WEBHOOK_SECRET or not header:
        return False
    partes = {}
    for parte in header.split(","):
        if "=" in parte:
            clave, valor = parte.split("=", 1)
            partes.setdefault(clave, []).append(valor)
    try:
        timestamp = int(partes.get("t", [""])[0])
    except (TypeError, ValueError):
        return False
    if abs(time.time() - timestamp) > 300:
        return False
    mensaje = str(timestamp).encode("ascii") + b"." + payload
    esperado = hmac.new(STRIPE_WEBHOOK_SECRET.encode("utf-8"),
                        mensaje, hashlib.sha256).hexdigest()
    return any(hmac.compare_digest(esperado, firma)
               for firma in partes.get("v1", []))


def liberar_stock_pendiente(db, payment_ref, nuevo_estado="cancelado"):
    """Libera reservas solo para pedidos que siguen pendientes de pago."""
    pedidos = db.execute(
        "SELECT id, product_id, cantidad FROM orders "
        "WHERE payment_ref = ? AND estado = 'pendiente_pago'", (payment_ref,)
    ).fetchall()
    for pedido in pedidos:
        db.execute("UPDATE products SET stock = stock + ?, vendido = 0 WHERE id = ?",
                   (pedido["cantidad"], pedido["product_id"]))
        db.execute("UPDATE orders SET estado = ? WHERE id = ? AND estado = 'pendiente_pago'",
                   (nuevo_estado, pedido["id"]))
    return len(pedidos)


def marcar_reembolsado(db, order_id, refund_id):
    pedido = db.execute("SELECT * FROM orders WHERE id = ?", (order_id,)).fetchone()
    if pedido is None:
        return False
    cur = db.execute(
        "UPDATE orders SET estado = 'reembolsado', stripe_refund_id = ? "
        "WHERE id = ? AND estado IN ('pagado','enviado','disputa',"
        "'reembolso_requerido','reembolso_pendiente')",
        (refund_id or "", order_id))
    if cur.rowcount != 1:
        return False
    db.execute("UPDATE products SET stock = stock + ?, vendido = 0 WHERE id = ?",
               (pedido["cantidad"], pedido["product_id"]))
    return True


def solicitar_reembolso_tarjeta(order_id):
    """Solicita un reembolso real a la tarjeta original mediante Stripe."""
    db = get_db()
    pedido = _pedido(db, order_id)
    if pedido is None:
        raise RuntimeError("No se encontró el pedido.")
    if pedido["estado"] == "reembolsado":
        return "Este pedido ya está reembolsado."
    if pedido["estado"] == "reembolso_pendiente":
        return "El reembolso ya está en proceso con el banco."
    if pedido["estado"] not in ("pagado", "enviado", "disputa", "reembolso_requerido"):
        raise RuntimeError("Este pedido no tiene un estado que permita reembolso.")
    if not pedido["payment_intent_id"]:
        raise RuntimeError("Este pedido es anterior al pago con tarjeta y no tiene un cobro de Stripe asociado.")
    centavos = int(round(float(pedido["monto_pagado"]) * 100))
    if centavos <= 0:
        raise RuntimeError("El importe del pedido no es válido para reembolso.")
    respuesta = stripe_api(
        "POST", "/refunds",
        {"payment_intent": pedido["payment_intent_id"],
         "amount": str(centavos),
         "reason": "requested_by_customer",
         "metadata[mercadito_order_id]": str(order_id)},
        idempotency_key=f"mercadito-refund-order-{order_id}")
    refund_id = respuesta.get("id", "")
    estado = respuesta.get("status")
    db.execute("BEGIN IMMEDIATE")
    try:
        if estado == "succeeded":
            marcado = marcar_reembolsado(db, order_id, refund_id)
            db.commit()
            return "Reembolso enviado a la tarjeta original." if marcado else "Stripe confirmó el reembolso; revisa el estado del pedido."
        if estado == "pending":
            db.execute(
                "UPDATE orders SET estado = 'reembolso_pendiente', stripe_refund_id = ? "
                "WHERE id = ? AND estado != 'reembolsado'", (refund_id, order_id))
            db.commit()
            return "Stripe recibió el reembolso; está pendiente de confirmación del banco."
        if estado == "failed":
            db.execute("UPDATE orders SET estado = 'reembolso_fallido', stripe_refund_id = ? WHERE id = ?",
                       (refund_id, order_id))
            db.commit()
            return "El banco o la red rechazó el reembolso. El administrador debe revisarlo en Stripe."
        db.rollback()
        raise RuntimeError("Stripe no confirmó el reembolso. Revisa el panel de pagos.")
    except Exception:
        if db.in_transaction:
            db.rollback()
        raise
def _pedido(db, oid):
    return db.execute(
        "SELECT o.*, p.vendedor_id, p.titulo FROM orders o "
        "JOIN products p ON p.id = o.product_id WHERE o.id = ?", (oid,)).fetchone()


def liberar_pedido(db, o, desde, detalle="Pedido completado"):
    """Cierra el pedido como entrega confirmada, sin transferir fondos.
    Devuelve True si cambió el estado y evita cerrar dos veces el pedido."""
    marcas = ",".join("?" * len(desde))
    cur = db.execute(f"UPDATE orders SET estado = 'liberado' "
                     f"WHERE id = ? AND estado IN ({marcas})", (o["id"], *desde))
    if cur.rowcount != 1:
        return False
    # La confirmación de entrega solo cierra el pedido. Stripe liquida el cobro
    # al titular de la cuenta; la transferencia al vendedor no es automática.
    return True


_ultimo_barrido = {"t": 0.0}


def procesar_vencidos(db):
    """Marca pedidos sin envío para revisión de reembolso y cierra entregas vencidas."""
    ahora = time.time()
    if ahora - _ultimo_barrido["t"] < 60:
        return
    _ultimo_barrido["t"] = ahora
    ahora = int(ahora)
    db.execute("BEGIN IMMEDIATE")
    try:
        db.execute(
            "UPDATE orders SET estado = 'reembolso_requerido' "
            "WHERE estado = 'pagado' AND creado_ts > 0 AND creado_ts + ? < ?",
            (DIAS_ENVIO * 86400, ahora))
        for o in db.execute(
                "SELECT id FROM orders WHERE estado = 'enviado' AND limite_ts > 0 "
                "AND limite_ts < ?", (ahora,)).fetchall():
            liberar_pedido(db, _pedido(db, o["id"]), ("enviado",),
                           "liberado automáticamente")
        db.commit()
    except Exception:
        db.rollback()
        raise
@app.before_request
def cargar_usuario():
    uid = session.get("user_id")
    g.user = None
    if uid:
        g.user = get_db().execute(
            "SELECT * FROM users WHERE id = ?", (uid,)).fetchone()
    if request.endpoint != "static":
        procesar_vencidos(get_db())


@app.template_filter("mxn")
def f_mxn(v):
    return f"${float(v):,.2f} MXN"


@app.context_processor
def inyectar():
    return {"MONEDA": MONEDA, "ESTADOS": ESTADOS,
            "DIAS_ENVIO": DIAS_ENVIO, "DIAS_CONFIRMAR": DIAS_CONFIRMAR,
            "carrito_n": sum(leer_carrito().values())}


def login_required(f):
    @wraps(f)
    def wrapper(*a, **kw):
        if g.user is None:
            flash("Inicia sesión para continuar.")
            return redirect(url_for("login", next=request.path))
        return f(*a, **kw)
    return wrapper


def admin_required(f):
    @wraps(f)
    @login_required
    def wrapper(*a, **kw):
        if not g.user["es_admin"]:
            abort(403)
        return f(*a, **kw)
    return wrapper


def vendedor_required(f):
    @wraps(f)
    @login_required
    def wrapper(*a, **kw):
        if not g.user["es_vendedor"]:
            flash("Necesitas una cuenta de vendedor.")
            return redirect(url_for("index"))
        return f(*a, **kw)
    return wrapper
def guardar_fotos(archivos, product_id):
    db = get_db()
    for f in archivos:
        if not f or not f.filename:
            continue
        ext = f.filename.rsplit(".", 1)[-1].lower()
        if ext not in EXTENSIONES:
            continue
        nombre = f"{uuid.uuid4().hex}.{ext}"
        f.save(os.path.join(UPLOADS, nombre))
        db.execute("INSERT INTO images (product_id, archivo) VALUES (?, ?)",
                   (product_id, nombre))


def leer_carrito():
    """Carrito como {id_producto: cantidad} (acepta el formato antiguo, una lista)."""
    c = session.get("carrito", {})
    if isinstance(c, list):
        c = {str(i): 1 for i in c}
    salida = {}
    for k, v in c.items():
        try:
            salida[int(k)] = max(1, int(v))
        except (TypeError, ValueError):
            pass
    return salida


def guardar_carrito(c):
    session["carrito"] = {str(k): v for k, v in c.items()}


def entero(texto, defecto=None):
    try:
        return int(texto)
    except (TypeError, ValueError):
        return defecto
@app.route("/")
def index():
    q = request.args.get("q", "").strip()
    cat = request.args.get("categoria", "").strip()
    db = get_db()
    sql = ("SELECT p.*, (SELECT archivo FROM images WHERE product_id = p.id "
           "LIMIT 1) AS foto, "
           "(SELECT AVG(r.calificacion) FROM product_reviews r "
           "WHERE r.product_id = p.id) AS promedio_calificacion, "
           "(SELECT COUNT(*) FROM product_reviews r "
           "WHERE r.product_id = p.id) AS total_calificaciones "
           "FROM products p WHERE p.stock > 0 AND p.activo = 1")
    params = []
    if q:
        sql += " AND (p.titulo LIKE ? OR p.descripcion LIKE ?)"
        params += [f"%{q}%", f"%{q}%"]
    if cat:
        sql += " AND p.categoria = ?"
        params.append(cat)
    sql += " ORDER BY p.id DESC"
    productos = db.execute(sql, params).fetchall()
    categorias = [r[0] for r in db.execute(
        "SELECT DISTINCT categoria FROM products WHERE stock > 0 AND activo = 1 "
        "ORDER BY categoria")]
    return render_template("index.html", productos=productos, q=q, cat=cat,
                           categorias=categorias)


@app.route("/producto/<int:pid>")
def producto(pid):
    db = get_db()
    p = db.execute(
        "SELECT p.*, u.nombre AS vendedor, AVG(r.calificacion) AS promedio_calificacion, "
        "COUNT(r.id) AS total_calificaciones FROM products p "
        "JOIN users u ON u.id = p.vendedor_id "
        "LEFT JOIN product_reviews r ON r.product_id = p.id "
        "WHERE p.id = ? GROUP BY p.id", (pid,)).fetchone()
    if p is None:
        abort(404)
    fotos = db.execute("SELECT archivo FROM images WHERE product_id = ?",
                       (pid,)).fetchall()
    resenas = db.execute(
        "SELECT r.*, u.nombre AS comprador FROM product_reviews r "
        "JOIN users u ON u.id = r.comprador_id "
        "WHERE r.product_id = ? ORDER BY r.id DESC", (pid,)).fetchall()
    pedido_calificable = None
    if g.user:
        pedido_calificable = db.execute(
            "SELECT o.id FROM orders o WHERE o.product_id = ? "
            "AND o.comprador_id = ? AND o.estado = 'liberado' "
            "AND NOT EXISTS (SELECT 1 FROM product_reviews r WHERE r.order_id = o.id) "
            "ORDER BY o.id DESC LIMIT 1", (pid, g.user["id"])).fetchone()
    en_carrito = pid in leer_carrito()
    return render_template("producto.html", p=p, fotos=fotos,
                           en_carrito=en_carrito, resenas=resenas,
                           pedido_calificable=pedido_calificable)


@app.route("/producto/<int:pid>/calificar", methods=["POST"])
@login_required
def calificar_producto(pid):
    try:
        calificacion = int(request.form.get("calificacion", "0"))
    except (TypeError, ValueError):
        calificacion = 0
    comentario = request.form.get("comentario", "").strip()[:500]
    try:
        pedido_id = int(request.form.get("pedido_id", "0"))
    except (TypeError, ValueError):
        pedido_id = 0

    if calificacion < 1 or calificacion > 5:
        flash("Selecciona una calificación de 1 a 5 estrellas.")
        return redirect(url_for("producto", pid=pid))

    db = get_db()
    pedido = db.execute(
        "SELECT id FROM orders WHERE id = ? AND product_id = ? "
        "AND comprador_id = ? AND estado = 'liberado'",
        (pedido_id, pid, g.user["id"])).fetchone()
    if pedido is None:
        flash("Solo puedes calificar un producto que hayas recibido y confirmado.")
        return redirect(url_for("producto", pid=pid))

    try:
        db.execute(
            "INSERT INTO product_reviews "
            "(product_id, order_id, comprador_id, calificacion, comentario) "
            "VALUES (?, ?, ?, ?, ?)",
            (pid, pedido_id, g.user["id"], calificacion, comentario))
        db.commit()
        flash("¡Gracias! Tu calificación fue publicada.")
    except sqlite3.IntegrityError:
        db.rollback()
        flash("Este pedido ya tiene una calificación.")
    return redirect(url_for("producto", pid=pid))
@app.route("/registro", methods=["GET", "POST"])
def registro():
    if request.method == "POST":
        nombre = request.form["nombre"].strip()
        email = request.form["email"].strip().lower()
        password = request.form["password"]
        es_vendedor = 0  # Los vendedores se autorizan exclusivamente desde VORTEX mediante SSO.
        if not nombre or not email or len(password) < 6:
            flash("Completa todos los campos (contraseña de 6+ caracteres).")
        else:
            try:
                db = get_db()
                db.execute(
                    "INSERT INTO users (nombre, email, password, es_vendedor) "
                    "VALUES (?, ?, ?, ?)",
                    (nombre, email, generate_password_hash(password), es_vendedor))
                db.commit()
                flash("Cuenta creada. Ya puedes iniciar sesión.")
                return redirect(url_for("login"))
            except sqlite3.IntegrityError:
                flash("Ese correo ya está registrado.")
    return render_template("registro.html")


@app.route("/sso/vortex", methods=["POST"])
def vortex_sso():
    """Consume un ticket HMAC de un solo uso emitido por VORTEX."""
    if not VORTEX_SSO_SECRET or len(VORTEX_SSO_SECRET) < 32:
        abort(503, "SSO no configurado")
    ticket = request.form.get("ticket", "")
    try:
        encoded, supplied = ticket.split(".", 1)
        expected = hmac.new(VORTEX_SSO_SECRET.encode(), encoded.encode(), hashlib.sha256).digest()
        got = base64.urlsafe_b64decode(supplied + "=" * (-len(supplied) % 4))
        if not hmac.compare_digest(expected, got):
            abort(401, "Ticket SSO inválido")
        payload = json.loads(base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4)))
        if not isinstance(payload, dict):
            abort(401, "Ticket SSO inválido")
        now = int(time.time())
        if payload.get("exp", 0) < now or payload.get("iat", 0) > now + 5:
            abort(401, "Ticket SSO vencido")
        vortex_id = str(payload["sub"]); workspace = str(payload["workspace"]); jti = str(payload["jti"])
        nombre = str(payload["username"])[:100]
        if not vortex_id.isdigit() or not workspace.isdigit() or not re.fullmatch(r"[a-f0-9]{48}", jti):
            abort(401, "Ticket SSO inválido")
    except (ValueError, KeyError, TypeError, binascii.Error, json.JSONDecodeError):
        abort(401, "Ticket SSO inválido")
    db = get_db()
    try:
        db.execute("INSERT INTO vortex_sso_nonces(jti,expires,consumed) VALUES(?,?,1)", (jti, payload["exp"]))
    except sqlite3.IntegrityError:
        abort(401, "Este acceso ya fue utilizado")
    # Cuenta técnica vinculada al ID de VORTEX y al espacio de trabajo; no crea contraseña conocida.
    email = f"vortex-{workspace}-{vortex_id}@sso.invalid"
    u = db.execute("SELECT id FROM users WHERE email=?", (email,)).fetchone()
    if u:
        uid = u["id"]
        db.execute("UPDATE users SET nombre=?, es_vendedor=1 WHERE id=?", (nombre, uid))
    else:
        random_password = hashlib.sha256(os.urandom(64)).hexdigest()
        cur = db.execute("INSERT INTO users(nombre,email,password,es_vendedor) VALUES(?,?,?,1)",
                         (nombre, email, generate_password_hash(random_password)))
        uid = cur.lastrowid
    db.commit()
    session.clear(); session["user_id"] = uid; session["vortex_identity"] = f"{workspace}:{vortex_id}"
    session.permanent = True
    flash("Sesión conectada. Los vendedores administran sus publicaciones desde VORTEX; Mercadito es la tienda para compradores.")
    return redirect(url_for("index"))


@app.route("/login", methods=["GET", "POST"])
def login():
    if request.method == "POST":
        email = request.form["email"].strip().lower()
        u = get_db().execute("SELECT * FROM users WHERE email = ?",
                             (email,)).fetchone()
        if u and check_password_hash(u["password"], request.form["password"]):
            carrito = session.get("carrito", {})
            session.clear()
            session["user_id"] = u["id"]
            session["carrito"] = carrito
            nxt = request.args.get("next", "")
            return redirect(nxt if nxt.startswith("/") else url_for("index"))
        flash("Correo o contraseña incorrectos.")
    return render_template("login.html")


@app.route("/logout")
def logout():
    session.clear()
    return redirect(url_for("index"))


# Compatibilidad con enlaces guardados de versiones anteriores.
@app.route("/billetera")
@login_required
def billetera():
    flash("Mercadito ahora utiliza pagos directos con tarjeta en pesos mexicanos.")
    return redirect(url_for("carrito"))
@app.route("/carrito")
def carrito():
    c = leer_carrito()
    items = []
    total = 0.0
    if c:
        marcas = ",".join("?" * len(c))
        filas = get_db().execute(
            "SELECT p.*, (SELECT archivo FROM images WHERE product_id = p.id "
            f"LIMIT 1) AS foto FROM products p WHERE p.id IN ({marcas}) AND p.activo = 1",
            list(c)).fetchall()
        # Quita del carrito los productos que ya fueron eliminados de la tienda.
        encontrados = {p["id"] for p in filas}
        obsoletos = set(c) - encontrados
        if obsoletos:
            for pid in obsoletos:
                c.pop(pid, None)
            guardar_carrito(c)
            flash("Quitamos del carrito un producto que ya no está disponible.")

        ajustado = False
        for p in filas:
            qty = c[p["id"]]
            disponible = p["stock"] > 0
            if disponible and qty > p["stock"]:
                qty = c[p["id"]] = p["stock"]
                ajustado = True
            sub = round(p["precio"] * qty, 2) if disponible else 0.0
            total += sub
            items.append({"p": p, "cantidad": qty, "subtotal": sub,
                          "disponible": disponible})
        if ajustado:
            guardar_carrito(c)
            flash("Ajustamos algunas cantidades al stock disponible.")
    total = round(total, 2)
    return render_template("carrito.html", items=items, total=total,
                           envio=session.get("envio", {}))


@app.route("/carrito/agregar/<int:pid>", methods=["POST"])
def carrito_agregar(pid):
    p = get_db().execute("SELECT * FROM products WHERE id = ? AND activo = 1", (pid,)).fetchone()
    if p is None:
        abort(404)
    if p["stock"] <= 0:
        flash("Este producto está agotado.")
        return redirect(url_for("producto", pid=pid))
    if g.user and p["vendedor_id"] == g.user["id"]:
        flash("No puedes comprar tu propio producto.")
        return redirect(url_for("producto", pid=pid))
    cant = max(1, entero(request.form.get("cantidad"), 1))
    c = leer_carrito()
    nuevo = c.get(pid, 0) + cant
    if nuevo > p["stock"]:
        nuevo = p["stock"]
        flash(f"Solo hay {p['stock']} disponibles.")
    c[pid] = nuevo
    guardar_carrito(c)
    if request.form.get("ahora"):
        return redirect(url_for("carrito"))
    flash("Agregado al carrito.")
    return redirect(url_for("producto", pid=pid))


@app.route("/carrito/cantidad/<int:pid>", methods=["POST"])
def carrito_cantidad(pid):
    c = leer_carrito()
    n = entero(request.form.get("cantidad"))
    if n is None:
        flash("Ingresa una cantidad válida.")
        return redirect(url_for("carrito"))
    if n < 1:
        c.pop(pid, None)
    elif pid in c:
        p = get_db().execute("SELECT stock FROM products WHERE id = ?", (pid,)).fetchone()
        if p is None:
            c.pop(pid, None)
            flash("El producto ya no está disponible y se quitó del carrito.")
        elif p["stock"] > 0 and n > p["stock"]:
            c[pid] = p["stock"]
            flash(f"Solo hay {p['stock']} disponibles; ajustamos la cantidad.")
        else:
            c[pid] = n
    guardar_carrito(c)
    return redirect(url_for("carrito"))


@app.route("/carrito/quitar/<int:pid>", methods=["POST"])
def carrito_quitar(pid):
    c = leer_carrito()
    c.pop(pid, None)
    guardar_carrito(c)
    return redirect(url_for("carrito"))


@app.route("/checkout", methods=["POST"])
@login_required
def checkout():
    c = leer_carrito()
    if not c:
        flash("Tu carrito está vacío.")
        return redirect(url_for("carrito"))
    if not STRIPE_SECRET_KEY:
        flash("El pago con tarjeta todavía no está configurado. El administrador debe añadir las claves de Stripe en el servidor.")
        return redirect(url_for("carrito"))

    envio = {k: request.form.get(k, "").strip()[:n] for k, n in LIM_ENVIO.items()}
    session["envio"] = envio
    if (not envio["nombre"] or not envio["direccion"] or not envio["ciudad"]
            or not TEL_RE.match(envio["telefono"])):
        flash("Completa tus datos de envío: nombre, teléfono válido, dirección y ciudad.")
        return redirect(url_for("carrito"))

    payment_ref = uuid.uuid4().hex
    db = get_db()
    lineas_stripe = []
    db.execute("BEGIN IMMEDIATE")
    try:
        for pid, qty in c.items():
            p = db.execute("SELECT * FROM products WHERE id = ? AND activo = 1", (pid,)).fetchone()
            if p is None or p["vendedor_id"] == g.user["id"]:
                raise ValueError(f"El producto #{pid} ya no está disponible para comprar.")
            if p["stock"] < qty:
                raise ValueError(f"De «{p['titulo']}» solo quedan {p['stock']} unidades.")
            precio_unitario = int(round(float(p["precio"]) * 100))
            if precio_unitario < 1:
                raise ValueError(f"El precio de «{p['titulo']}» debe ser de al menos $0.01 MXN.")
            importe_linea = round(float(p["precio"]) * qty, 2)
            db.execute(
                "INSERT INTO orders (product_id, comprador_id, cantidad, precio, tx, "
                "env_nombre, env_telefono, env_direccion, env_ciudad, env_notas, "
                "moneda, monto_pagado, estado, creado_ts, payment_ref) "
                "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'MXN', ?, 'pendiente_pago', ?, ?)",
                (p["id"], g.user["id"], qty, importe_linea, payment_ref,
                 envio["nombre"], envio["telefono"], envio["direccion"],
                 envio["ciudad"], envio["notas"], importe_linea,
                 int(time.time()), payment_ref))
            stock_actualizado = db.execute(
                "UPDATE products SET stock = stock - ?, "
                "vendido = CASE WHEN stock - ? <= 0 THEN 1 ELSE 0 END "
                "WHERE id = ? AND stock >= ? AND activo = 1",
                (qty, qty, p["id"], qty))
            if stock_actualizado.rowcount != 1:
                raise ValueError(f"El stock de «{p['titulo']}» cambió. Revisa tu carrito.")
            lineas_stripe.append({"titulo": str(p["titulo"])[:200],
                                  "descripcion": str(p["descripcion"] or "")[:500],
                                  "precio_centavos": precio_unitario,
                                  "cantidad": qty})
        db.commit()
    except ValueError as exc:
        db.rollback()
        flash(str(exc))
        return redirect(url_for("carrito"))
    except Exception:
        db.rollback()
        raise

    base_url = PUBLIC_BASE_URL or request.url_root.rstrip("/")
    success_url = (base_url + url_for("checkout_resultado")
                   + "?session_id={CHECKOUT_SESSION_ID}")
    cancel_url = (base_url + url_for("checkout_cancelado")
                  + "?ref=" + payment_ref)
    form = {
        "mode": "payment",
        "locale": "es-419",
        "payment_method_types[0]": "card",
        "success_url": success_url,
        "cancel_url": cancel_url,
        "client_reference_id": payment_ref,
        "customer_email": g.user["email"],
        "metadata[payment_ref]": payment_ref,
        "payment_intent_data[metadata][payment_ref]": payment_ref,
        "expires_at": str(int(time.time()) + 1800),
    }
    for i, linea in enumerate(lineas_stripe):
        form[f"line_items[{i}][price_data][currency]"] = "mxn"
        form[f"line_items[{i}][price_data][unit_amount]"] = str(linea["precio_centavos"])
        form[f"line_items[{i}][price_data][product_data][name]"] = linea["titulo"]
        if linea["descripcion"]:
            form[f"line_items[{i}][price_data][product_data][description]"] = linea["descripcion"]
        form[f"line_items[{i}][quantity]"] = str(linea["cantidad"])

    try:
        checkout_session = stripe_api("POST", "/checkout/sessions", form,
                                      idempotency_key="mercadito-checkout-" + payment_ref)
        checkout_url = checkout_session.get("url")
        session_id = checkout_session.get("id")
        if not checkout_url or not session_id:
            raise RuntimeError("Stripe no devolvió el enlace de pago esperado.")
        db.execute(
            "UPDATE orders SET checkout_session_id = ?, tx = ? WHERE payment_ref = ?",
            (session_id, session_id, payment_ref))
        db.commit()
    except Exception as exc:
        db.execute("BEGIN IMMEDIATE")
        try:
            liberar_stock_pendiente(db, payment_ref, "cancelado")
            db.commit()
        except Exception:
            db.rollback()
            raise
        app.logger.warning("No se pudo crear la sesión de tarjeta: %s", exc)
        flash(str(exc) if isinstance(exc, RuntimeError)
              else "No se pudo iniciar el pago. Inténtalo de nuevo.")
        return redirect(url_for("carrito"))

    return redirect(checkout_url)


@app.route("/checkout/resultado")
@login_required
def checkout_resultado():
    session_id = request.args.get("session_id", "")[:200]
    db = get_db()
    pedido = db.execute(
        "SELECT payment_ref, estado FROM orders WHERE checkout_session_id = ? "
        "AND comprador_id = ? LIMIT 1", (session_id, g.user["id"])).fetchone()
    if pedido is None:
        flash("No encontramos ese pago en tu cuenta.")
    elif pedido["estado"] == "pagado":
        session["carrito"] = {}
        flash("Pago con tarjeta confirmado. Tu pedido aparece en Mis compras.")
    else:
        flash("Regresaste del pago. Estamos esperando la confirmación segura del banco; revisa Mis compras en unos momentos.")
    return redirect(url_for("mis_compras"))


@app.route("/checkout/cancelado")
@login_required
def checkout_cancelado():
    payment_ref = request.args.get("ref", "")[:64]
    pedido = get_db().execute(
        "SELECT id FROM orders WHERE payment_ref = ? AND comprador_id = ? LIMIT 1",
        (payment_ref, g.user["id"])).fetchone()
    if pedido:
        flash("No completaste el pago. La reserva se liberará cuando venza la sesión de pago.")
    else:
        flash("No se encontró la sesión de pago.")
    return redirect(url_for("mis_compras") if pedido else url_for("carrito"))


def procesar_pago_aprobado(objeto_sesion):
    payment_ref = (objeto_sesion.get("metadata") or {}).get("payment_ref", "")
    if not payment_ref or objeto_sesion.get("payment_status") != "paid":
        return False
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    try:
        pedidos = db.execute(
            "SELECT id, monto_pagado, estado FROM orders WHERE payment_ref = ?",
            (payment_ref,)).fetchall()
        if not pedidos:
            db.rollback()
            return False
        esperado = sum(int(round(float(p["monto_pagado"]) * 100)) for p in pedidos)
        recibido = objeto_sesion.get("amount_total")
        moneda = str(objeto_sesion.get("currency", "")).lower()
        if recibido != esperado or moneda != "mxn":
            db.execute("UPDATE orders SET estado = 'revision_pago' WHERE payment_ref = ?",
                       (payment_ref,))
            db.commit()
            app.logger.error("Pago en revisión por importe/moneda: referencia %s", payment_ref)
            return True
        payment_intent = objeto_sesion.get("payment_intent") or ""
        if isinstance(payment_intent, dict):
            payment_intent = payment_intent.get("id", "")
        session_id = objeto_sesion.get("id", "")
        db.execute(
            "UPDATE orders SET estado = 'pagado', payment_intent_id = ?, "
            "checkout_session_id = ?, tx = ?, moneda = 'MXN' "
            "WHERE payment_ref = ? AND estado = 'pendiente_pago'",
            (payment_intent, session_id, session_id, payment_ref))
        db.commit()
        return True
    except Exception:
        db.rollback()
        raise


def procesar_sesion_expirada(objeto_sesion):
    payment_ref = (objeto_sesion.get("metadata") or {}).get("payment_ref", "")
    if not payment_ref:
        return False
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    try:
        liberar_stock_pendiente(db, payment_ref, "cancelado")
        db.commit()
        return True
    except Exception:
        db.rollback()
        raise


def procesar_reembolso_actualizado(objeto_reembolso):
    order_id = (objeto_reembolso.get("metadata") or {}).get("mercadito_order_id")
    try:
        order_id = int(order_id)
    except (TypeError, ValueError):
        return False
    db = get_db()
    db.execute("BEGIN IMMEDIATE")
    try:
        if objeto_reembolso.get("status") == "succeeded":
            marcar_reembolsado(db, order_id, objeto_reembolso.get("id", ""))
        elif objeto_reembolso.get("status") == "failed":
            db.execute("UPDATE orders SET estado = 'reembolso_fallido' WHERE id = ? "
                       "AND estado = 'reembolso_pendiente'", (order_id,))
        db.commit()
        return True
    except Exception:
        db.rollback()
        raise


@app.route("/stripe/webhook", methods=["POST"])
def stripe_webhook():
    payload = request.get_data(cache=False)
    if not verificar_firma_stripe(payload, request.headers.get("Stripe-Signature", "")):
        abort(400)
    try:
        evento = json.loads(payload.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        abort(400)
    event_id = evento.get("id", "")
    event_type = evento.get("type", "")
    if not event_id:
        abort(400)
    db = get_db()
    if db.execute("SELECT 1 FROM stripe_events WHERE event_id = ?", (event_id,)).fetchone():
        return "", 200
    objeto = (evento.get("data") or {}).get("object") or {}
    try:
        if event_type == "checkout.session.completed":
            procesar_pago_aprobado(objeto)
        elif event_type == "checkout.session.expired":
            procesar_sesion_expirada(objeto)
        elif event_type == "refund.updated":
            procesar_reembolso_actualizado(objeto)
        db.execute("INSERT INTO stripe_events (event_id, processed_ts) VALUES (?, ?)",
                   (event_id, int(time.time())))
        db.commit()
    except Exception:
        db.rollback()
        app.logger.exception("No se pudo procesar el webhook de Stripe %s", event_type)
        return "", 500
    return "", 200


PAGADO = ("CASE WHEN o.monto_pagado > 0 THEN o.monto_pagado "
          "WHEN o.precio > 0 THEN o.precio ELSE p.precio END")


@app.route("/mis-compras")
@login_required
def mis_compras():
    compras = get_db().execute(
        "SELECT o.id AS oid, o.estado, o.guia, o.limite_ts, o.motivo_disputa, "
        "o.creado, o.tx, o.cantidad, o.env_direccion, o.env_ciudad, "
        f"o.moneda, {PAGADO} AS pagado, p.id AS pid, p.titulo, "
        "u.nombre AS vendedor FROM orders o "
        "JOIN products p ON p.id = o.product_id "
        "JOIN users u ON u.id = p.vendedor_id WHERE o.comprador_id = ? "
        "ORDER BY o.id DESC", (g.user["id"],)).fetchall()
    return render_template("mis_compras.html", compras=compras)
@app.route("/api/integrations/vortex/products", methods=["POST"])
def recibir_producto_vortex():
    """Recibe altas, cambios y bajas de VORTEX con firma HMAC y protección anti-replay."""
    if not VORTEX_SSO_SECRET or len(VORTEX_SSO_SECRET) < 32:
        abort(503, "Sincronización VORTEX no configurada")
    body = request.get_json(silent=True)
    if not isinstance(body, dict):
        abort(400, "Cuerpo JSON inválido")
    encoded = body.get("payload", "")
    signature = body.get("signature", "")
    if (not isinstance(encoded, str) or not encoded or len(encoded) > 1000000
            or not re.fullmatch(r"[A-Za-z0-9_-]+", encoded)):
        abort(400, "Payload inválido")
    if (not isinstance(signature, str) or len(signature) > 200
            or not re.fullmatch(r"[A-Za-z0-9_-]+", signature)):
        abort(401, "Firma inválida")
    expected = hmac.new(VORTEX_SSO_SECRET.encode("utf-8"), encoded.encode("ascii", "ignore"), hashlib.sha256).digest()
    try:
        supplied = base64.urlsafe_b64decode(signature + "=" * (-len(signature) % 4))
        raw = base64.urlsafe_b64decode(encoded + "=" * (-len(encoded) % 4))
        payload = json.loads(raw.decode("utf-8"))
    except (ValueError, TypeError, binascii.Error, UnicodeDecodeError, json.JSONDecodeError):
        abort(401, "Payload o firma inválidos")
    if not hmac.compare_digest(expected, supplied):
        abort(401, "Firma de VORTEX inválida")
    if not isinstance(payload, dict):
        abort(400, "Payload JSON inválido")

    now = int(time.time())
    try:
        issued = int(payload.get("iat", 0))
        expires = int(payload.get("exp", 0))
        workspace_id = int(payload.get("workspaceId", 0))
        seller_id = int(payload.get("vortexUserId", 0))
        vortex_product_id = int(payload.get("productId", 0))
        username = str(payload.get("username", "Vendedor VORTEX"))[:100].strip() or "Vendedor VORTEX"
    except (TypeError, ValueError, OverflowError):
        abort(400, "Identidad o tiempos inválidos")
    nonce = payload.get("nonce", "")
    if (issued <= 0 or abs(now - issued) > 60 or expires < now or expires > now + 180
            or not isinstance(nonce, str) or not re.fullmatch(r"[a-f0-9]{32,64}", nonce)
            or workspace_id < 1 or seller_id < 1 or vortex_product_id < 1):
        abort(401, "Solicitud vencida o inválida")

    product = payload.get("product")
    if not isinstance(product, dict):
        abort(400, "Faltan los datos del producto")
    titulo = str(product.get("title", "")).strip()[:160]
    descripcion = str(product.get("description", ""))[:4000]
    categoria = str(product.get("category", "")).strip()[:80]
    try:
        precio = round(float(product.get("price")), 2)
        stock = int(product.get("stock"))
    except (TypeError, ValueError, OverflowError):
        abort(400, "Precio o existencias inválidos")
    activo = payload.get("active") is True
    if (not titulo or not categoria or not math.isfinite(precio) or precio < 0
            or stock < 0 or stock > 100000):
        abort(400, "Revisa el nombre, categoría, precio y existencias")

    # Las imágenes se aceptan como data URL pequeña, solo en formatos raster permitidos.
    image_bytes = None
    image_ext = None
    image_url = product.get("image", "")
    if image_url:
        if not isinstance(image_url, str) or len(image_url) > 650000:
            abort(400, "La imagen supera el límite permitido")
        match = re.fullmatch(r"data:image/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})", image_url)
        if not match:
            abort(400, "Formato de imagen no permitido")
        mime, encoded_image = match.groups()
        try:
            image_bytes = base64.b64decode(encoded_image, validate=True)
        except (ValueError, binascii.Error):
            abort(400, "La imagen está dañada")
        if len(image_bytes) > 450 * 1024:
            abort(400, "La imagen debe pesar máximo 450 KB")
        signatures = {
            "png": image_bytes.startswith(b"\x89PNG\r\n\x1a\n"),
            "jpeg": image_bytes.startswith(b"\xff\xd8\xff"),
            "gif": image_bytes.startswith((b"GIF87a", b"GIF89a")),
            "webp": len(image_bytes) >= 12 and image_bytes[:4] == b"RIFF" and image_bytes[8:12] == b"WEBP",
        }
        if not signatures.get(mime, False):
            abort(400, "El contenido de la imagen no coincide con su formato")
        image_ext = "jpg" if mime == "jpeg" else mime

    db = get_db()
    try:
        # La firma autoriza al servidor VORTEX. Cada nonce solo puede utilizarse una vez.
        db.execute("INSERT INTO vortex_product_nonces(nonce, expires) VALUES(?, ?)", (nonce, expires))
    except sqlite3.IntegrityError:
        abort(409, "Esta sincronización ya fue procesada")

    # Crea o recupera una identidad técnica. El vendedor nunca inicia sesión ni cobra desde Mercadito.
    email = f"vortex-{workspace_id}-{seller_id}@sso.invalid"
    seller = db.execute("SELECT id FROM users WHERE email = ?", (email,)).fetchone()
    if seller:
        local_seller_id = seller["id"]
        db.execute("UPDATE users SET nombre = ?, es_vendedor = 1 WHERE id = ?",
                   (username, local_seller_id))
    else:
        random_password = hashlib.sha256(os.urandom(64)).hexdigest()
        cur = db.execute(
            "INSERT INTO users(nombre, email, password, es_vendedor) VALUES(?,?,?,1)",
            (username, email, generate_password_hash(random_password)))
        local_seller_id = cur.lastrowid

    existing = db.execute(
        "SELECT id FROM products WHERE vortex_workspace_id = ? AND vortex_product_id = ?",
        (workspace_id, vortex_product_id)).fetchone()
    vendido = 1 if stock == 0 else 0
    if existing:
        local_product_id = existing["id"]
        db.execute(
            "UPDATE products SET vendedor_id=?, titulo=?, descripcion=?, precio=?, categoria=?, "
            "stock=?, vendido=?, activo=?, vortex_seller_id=? "
            "WHERE id=?",
            (local_seller_id, titulo, descripcion, precio, categoria, stock, vendido,
             1 if activo else 0, seller_id, local_product_id))
        action = "actualizado"
    else:
        cur = db.execute(
            "INSERT INTO products(vendedor_id,titulo,descripcion,precio,categoria,vendido,stock,"
            "activo,vortex_workspace_id,vortex_product_id,vortex_seller_id) "
            "VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (local_seller_id, titulo, descripcion, precio, categoria, vendido, stock,
             1 if activo else 0, workspace_id, vortex_product_id, seller_id))
        local_product_id = cur.lastrowid
        action = "creado"

    if image_bytes is not None:
        current_images = db.execute(
            "SELECT archivo FROM images WHERE product_id = ? ORDER BY id", (local_product_id,)
        ).fetchall()
        identical = False
        if current_images:
            try:
                with open(os.path.join(UPLOADS, current_images[0]["archivo"]), "rb") as stored:
                    identical = stored.read() == image_bytes
            except OSError:
                identical = False
        if not identical:
            for old_image in current_images:
                try:
                    os.remove(os.path.join(UPLOADS, old_image["archivo"]))
                except OSError:
                    pass
            db.execute("DELETE FROM images WHERE product_id = ?", (local_product_id,))
            filename = f"{uuid.uuid4().hex}.{image_ext}"
            with open(os.path.join(UPLOADS, filename), "wb") as destination:
                destination.write(image_bytes)
            db.execute("INSERT INTO images(product_id, archivo) VALUES(?, ?)",
                       (local_product_id, filename))

    db.commit()
    return {"ok": True, "action": action, "productId": local_product_id,
            "vortexProductId": vortex_product_id, "active": activo, "stock": stock}


# Mercadito es para compradores. La administración del catálogo ocurre exclusivamente en VORTEX.
@app.route("/vender", methods=["GET", "POST"])
def vender():
    flash("Las publicaciones se crean y administran desde el módulo Vendedores de VORTEX.")
    return redirect(url_for("index"))


@app.route("/mis-productos")
def mis_productos():
    flash("Tu catálogo de vendedor se administra desde VORTEX.")
    return redirect(url_for("index"))


@app.route("/mis-ventas")
def mis_ventas():
    flash("La operación de vendedores se administra desde VORTEX.")
    return redirect(url_for("index"))


@app.route("/stock/<int:pid>", methods=["POST"])
def actualizar_stock(pid):
    abort(403, "Actualiza las existencias desde VORTEX.")


@app.route("/eliminar/<int:pid>", methods=["POST"])
def eliminar(pid):
    abort(403, "Desactiva la publicación desde VORTEX.")


init_db()

if __name__ == "__main__":
    import sys
    if len(sys.argv) == 3 and sys.argv[1] == "--admin":
        con = sqlite3.connect(DB)
        n = con.execute("UPDATE users SET es_admin = 1 WHERE email = ?",
                        (sys.argv[2].strip().lower(),)).rowcount
        con.commit(); con.close()
        print("Administrador asignado." if n else "No existe ese correo.")
        sys.exit(0)
    app.run(host="0.0.0.0", port=5000, debug=False)
