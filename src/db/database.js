// src/db/database.js
// =============================================
// Conexion PostgreSQL — reemplaza archivos JSON
// =============================================
const { Pool } = require("pg");
const bcrypt = require("bcryptjs");
const logger = require("../utils/logger");

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
});

async function initDB() {
  const client = await pool.connect();
  try {
    await client.query(`
      CREATE TABLE IF NOT EXISTS pedidos (
        id TEXT PRIMARY KEY,
        fecha TIMESTAMPTZ NOT NULL,
        estado TEXT NOT NULL DEFAULT 'pendiente',
        telefono_cliente TEXT,
        nombre_cliente TEXT,
        sucursal TEXT,
        items JSONB,
        tipo TEXT DEFAULT 'sucursal',
        direccion TEXT,
        colonia TEXT,
        municipio TEXT,
        estado_direccion TEXT,
        codigo_postal TEXT,
        referencias TEXT,
        ubicacion_gps JSONB,
        uber_delivery_id TEXT,
        uber_estado TEXT,
        uber_tracking_url TEXT,
        actualizado TIMESTAMPTZ
      );
    `);
    // La tabla "pedidos" ya existia en produccion antes de agregar nombre_cliente.
    // CREATE TABLE IF NOT EXISTS no modifica tablas ya creadas, por eso este ALTER
    // explicito es necesario para que la columna aparezca en la base de datos real.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS nombre_cliente TEXT;`);
    // Para precargar los datos de facturacion en el checkout de Netpay y que
    // el cliente no tenga que volver a escribir toda su direccion ahi.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS municipio TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS estado_direccion TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS codigo_postal TEXT;`);
    // Uber Direct: id de la entrega creada y su estatus mas reciente (para
    // relacionar los webhooks de seguimiento con el pedido correspondiente).
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS uber_delivery_id TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS uber_estado TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS uber_tracking_url TEXT;`);
    // CORRECCION: momento exacto en que se confirmo el pago (distinto de
    // "fecha", que es cuando se creo el pedido). El auto-cancelador de
    // pedidos "pendiente" sin aceptar debe contar sus 15 min desde que se
    // confirmo el pago, no desde la creacion -- si no, un pago que tardo en
    // completarse (o uno tardio, ya cancelado y luego honrado) hacia que el
    // pedido apareciera "vencido" casi de inmediato aunque el restaurante
    // apenas lo estuviera viendo.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS pago_confirmado_en TIMESTAMPTZ;`);
    // NUEVO (21-sep-2026, pedido por Diego): cupones de descuento. Se guarda
    // que codigo se uso (si alguno) y cuanto se descuento en pesos, para que
    // el dashboard y el mensaje de confirmacion siempre puedan mostrar el
    // total real cobrado sin tener que recalcularlo despues -- el total base
    // (sin descuento) se sigue derivando de "items" como siempre.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS cupon_codigo TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS descuento_porcentaje NUMERIC(5,2);`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS descuento_monto NUMERIC(10,2);`);
    // NUEVO (29-sep-2026, pedido por Diego): pedidos que una sucursal registra
    // a mano (cliente que llamo o llego directo, no via el bot de WhatsApp) y
    // para los que solo se genera un link de pago de Netpay -- "bot" (default)
    // sigue siendo el 99% de los pedidos, los que sí paso por la conversacion
    // de WhatsApp con la IA. Sirve para distinguirlos en el dashboard y en los
    // reportes, sin cambiar nada del comportamiento de los pedidos existentes.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS origen TEXT DEFAULT 'bot';`);
    // NUEVO (06-oct-2026, pedido por Diego, tras el incidente del certificado
    // SSL de Netpay): guarda el sessionId que Netpay regresa al generar el
    // link de pago, para poder preguntarle directamente a Netpay "¿ya se
    // pago esto?" como respaldo si su aviso automatico (webhook) nunca llega
    // -- ver src/utils/pago_respaldo.js.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS netpay_session_id TEXT;`);
    // NUEVO (06-oct-2026): ademas del sessionId (texto, el que va en la URL
    // del checkout), Netpay tambien regresa un "id" numerico interno al
    // crear la sesion de pago. La primera prueba real del respaldo (06-oct-2026)
    // demostro que consultar por el sessionId de texto da 404 -- es probable
    // que la API espere este id numerico en su lugar. Se guarda por separado
    // para poder usarlo (y para depurar a mano por SQL si hace falta).
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS netpay_checkout_id TEXT;`);
    // NUEVO (09-oct-2026, pedido por Diego): guardar el transactionId REAL de
    // Netpay (el que llega en el webhook "sessionLink.paid", distinto del
    // sessionId/checkoutId de arriba, que solo existen desde ANTES de pagar).
    // Antes este dato nunca se guardaba -- solo vivia un instante dentro del
    // webhook -- asi que no habia forma de reembolsar un pedido despues sin
    // ir a buscar el transactionId a mano en el panel de Netpay. Tambien se
    // guardan los ultimos 4 digitos (ya se le mandaban al cliente por
    // WhatsApp, pero no se guardaban) para poder mostrarlos en el dashboard
    // al momento de decidir un reembolso. reembolsado_en queda NULL hasta
    // que se reembolsa de verdad (ver reembolsarTransaccion en netpay.js y
    // el boton "Reembolsar" del dashboard).
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS netpay_transaction_id TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS netpay_last_four TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS reembolsado_en TIMESTAMPTZ;`);
    // NUEVO (17-nov-2026, integracion con el POS de Grupo Telnet, ver
    // src/utils/telnet_pos.js): guarda el resultado de mandarle este pedido
    // al POS de la sucursal. telnet_pedido_id es el numero que Telnet
    // regresa (se necesita para despues consultar su estatus con
    // requestType=getEstatus); telnet_estatus es el ultimo estatus conocido
    // (ENVIADO/PROCESANDO/LISTO/RECHAZADO/etc., ver seccion 9 del manual de
    // Telnet) o "ERROR"/"NO_CONFIGURADO" si nunca se pudo mandar;
    // telnet_error guarda el mensaje si algo fallo, para poder mostrarlo en
    // el dashboard sin tener que ir a buscarlo en los logs de Railway.
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS telnet_pedido_id TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS telnet_estatus TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS telnet_error TEXT;`);
    await client.query(`ALTER TABLE pedidos ADD COLUMN IF NOT EXISTS telnet_enviado_en TIMESTAMPTZ;`);
    // NUEVO (13-oct-2026, pedido por Diego: "se cierra sesion el dashboard,
    // deberia quedarse abierto"): las sesiones del dashboard antes vivian
    // SOLO en memoria (un Map dentro de auth.js) -- eso significaba que
    // CUALQUIER reinicio del servidor (cada redeploy en Railway) borraba a
    // todo mundo de sesion de golpe, sin aviso. Ahora se guardan aqui, en
    // la base de datos, para que sobrevivan a los redeploys. Tambien se
    // volvieron "deslizantes": cada peticion valida empuja la expiracion
    // otras 8h hacia adelante (ver obtenerSesion en auth.js), asi que una
    // sesion en uso activo nunca se corta a medio trabajo -- solo expira si
    // de verdad pasan 8h sin ninguna peticion.
    await client.query(`
      CREATE TABLE IF NOT EXISTS dashboard_sesiones (
        token TEXT PRIMARY KEY,
        usuario TEXT NOT NULL,
        rol TEXT NOT NULL,
        sucursal TEXT,
        sucursales JSONB,
        expira TIMESTAMPTZ NOT NULL,
        ultima_actividad TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS reservaciones (
        id TEXT PRIMARY KEY,
        fecha_registro TIMESTAMPTZ NOT NULL,
        estado TEXT NOT NULL DEFAULT 'confirmada',
        telefono_cliente TEXT,
        nombre TEXT,
        fecha TEXT,
        hora TEXT,
        personas INTEGER,
        sucursal TEXT,
        actualizado TIMESTAMPTZ
      );
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS conversaciones (
        telefono TEXT PRIMARY KEY,
        historial JSONB NOT NULL DEFAULT '[]',
        actualizado TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    // ── Panel de administracion: sucursales, menu y usuarios editables ──
    await client.query(`
      CREATE TABLE IF NOT EXISTS sucursales (
        id INTEGER PRIMARY KEY,
        nombre TEXT NOT NULL,
        tipo TEXT NOT NULL,
        zona TEXT,
        direccion TEXT,
        telefono TEXT,
        telefono_transferencia TEXT,
        whatsapp TEXT,
        horario_apertura TEXT,
        horario_cierre TEXT,
        lat NUMERIC,
        lng NUMERIC,
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // La tabla "sucursales" ya existia en produccion antes de agregar lat/lng
    // (necesarias para calcular distancia real al domicilio del cliente).
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS lat NUMERIC;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS lng NUMERIC;`);
    // Para poder desactivar temporalmente una sucursal (ej. mientras tiene un
    // menu distinto o algun otro problema) sin borrarla -- el bot deja de
    // ofrecerla/asignarle pedidos, pero sigue existiendo para referencia.
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS activo BOOLEAN DEFAULT TRUE;`);
    // NUEVO (26-ago-2026, para certificacion Uber Direct): componentes de la
    // direccion por separado (calle se deriva del texto de "direccion" al
    // momento de despachar, no hace falta guardarla aparte). Mientras estas
    // columnas queden NULL, uber_direct.js cae de vuelta a mandar el texto
    // completo de "direccion" -- no rompe nada mientras no se llenen. Se
    // llenan corriendo una vez scripts/backfill_direccion_sucursales.js.
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS colonia TEXT;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS municipio TEXT;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS estado_direccion TEXT;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS codigo_postal TEXT;`);
    // NUEVO (17-nov-2026, pedido por Diego: integracion con el POS de Grupo
    // Telnet para que el pedido llegue solo a la caja de la sucursal, ver
    // src/utils/telnet_pos.js): Grupo Telnet identifica cada sucursal con su
    // PROPIO numero (no es el mismo "id" que usamos aqui -- Telnet tiene 40
    // sucursales registradas de su lado, nosotros 25), y cada sucursal con
    // cobro con tarjeta necesita su propia terminal asignada por Telnet
    // (terminalTarjeta). telnet_activo es el interruptor por sucursal que
    // pidio Diego: aunque una sucursal ya tenga su numero/terminal de Telnet
    // configurados, el pedido SOLO se manda al POS si esta columna esta en
    // TRUE -- asi se puede activar el envio automatico sucursal por sucursal
    // (empezando con una sola como piloto) en vez de prender las 25 de golpe.
    // Por default queda en FALSE: una sucursal nueva (o todas, antes de
    // configurar esto) NUNCA manda nada a Telnet hasta que alguien la active
    // a proposito desde el panel de administracion.
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS telnet_sucursal_id INTEGER;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS telnet_terminal_tarjeta TEXT;`);
    await client.query(`ALTER TABLE sucursales ADD COLUMN IF NOT EXISTS telnet_activo BOOLEAN DEFAULT FALSE;`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS menu_items (
        id SERIAL PRIMARY KEY,
        categoria TEXT NOT NULL,
        nombre TEXT NOT NULL,
        precio NUMERIC(10,2) NOT NULL,
        descripcion TEXT,
        orden INTEGER DEFAULT 0,
        activo BOOLEAN DEFAULT TRUE,
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // NUEVO (17-nov-2026, integracion Telnet): la clave de producto de Grupo
    // Telnet para este platillo. A diferencia de "sucursal" (donde Telnet SI
    // distingue 40 sucursales distintas), el catalogo de productos que Diego
    // compartio es UNO SOLO compartido por todas las sucursales (todas las
    // claves empiezan "AP", ninguna trae distincion por sucursal) -- por eso
    // esta clave vive aqui, en el platillo, y no hace falta una tabla aparte
    // por sucursal. Queda NULL hasta que alguien la confirme a mano desde el
    // panel de administracion (ver la hoja de comparacion que se le mando a
    // Diego) -- un platillo sin esta clave simplemente no se puede incluir en
    // un pedido mandado a Telnet (ver telnet_pos.js: si falta, se avisa y NO
    // se envia nada, para no arriesgarse a mandar una clave equivocada).
    await client.query(`ALTER TABLE menu_items ADD COLUMN IF NOT EXISTS telnet_clave_producto TEXT;`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS dashboard_usuarios (
        usuario TEXT PRIMARY KEY,
        password TEXT NOT NULL,
        sucursal TEXT,
        rol TEXT NOT NULL DEFAULT 'sucursal',
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // NUEVO (26-sep-2026, pedido por Diego): rol "supervisor" -- ve varias
    // sucursales combinadas a la vez (a diferencia de "sucursal", que solo ve
    // una), sin llegar a ser "gerente" (que ve todas + administracion). Se
    // guarda como arreglo de Postgres (TEXT[]) porque un supervisor puede
    // tener cualquier cantidad de sucursales asignadas. La columna "sucursal"
    // (singular) sigue igual para el rol "sucursal" existente -- no se toca.
    await client.query(`ALTER TABLE dashboard_usuarios ADD COLUMN IF NOT EXISTS sucursales TEXT[];`);
    // Memoria de la ultima direccion de domicilio usada por cada telefono, para
    // poder ofrecerla en pedidos futuros ("¿enviamos a tu direccion de
    // siempre?") en vez de pedirla desde cero cada vez. Se actualiza cada vez
    // que un pedido a domicilio se crea con exito (ver crearPedidoDomicilioYPedirPago
    // y el registro directo por IA en whatsapp.js) -- siempre con la direccion
    // MAS RECIENTE, para que si el cliente se muda, la sugerencia se actualice sola.
    await client.query(`
      CREATE TABLE IF NOT EXISTS clientes (
        telefono TEXT PRIMARY KEY,
        nombre TEXT,
        direccion TEXT,
        colonia TEXT,
        municipio TEXT,
        estado_direccion TEXT,
        codigo_postal TEXT,
        lat NUMERIC,
        lng NUMERIC,
        maps_url TEXT,
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // NUEVO (21-sep-2026, pedido por Diego): campañas de cupones de
    // descuento, administrables desde el panel ("Podemos hacer campañas...
    // dependiendo del codigo sea el %"). El descuento aplica sobre el TOTAL
    // del pedido (no por platillo), para domicilio y sucursal por igual.
    await client.query(`
      CREATE TABLE IF NOT EXISTS cupones (
        codigo TEXT PRIMARY KEY,
        porcentaje NUMERIC(5,2) NOT NULL,
        fecha_inicio DATE,
        fecha_fin DATE,
        usos_maximos INTEGER,
        usos_actuales INTEGER NOT NULL DEFAULT 0,
        activo BOOLEAN NOT NULL DEFAULT TRUE,
        creado TIMESTAMPTZ DEFAULT NOW(),
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    // NUEVO (23-sep-2026, pedido por Diego): seguimiento de quejas de
    // clientes. El agente de IA las detecta solo en la conversacion normal
    // de WhatsApp (ver QUEJA O PROBLEMA DEL CLIENTE en agente.js), intenta
    // resolverlas con la informacion que tiene (SIN ofrecer compensacion por
    // su cuenta), y las registra aqui para que quede rastro -- resueltas por
    // el agente o no. "pedido_id" es solo una referencia best-effort al
    // pedido mas reciente de ese telefono al momento de la queja (puede
    // quedar NULL si el cliente nunca ha pedido).
    await client.query(`
      CREATE TABLE IF NOT EXISTS quejas (
        id TEXT PRIMARY KEY,
        fecha TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        telefono_cliente TEXT,
        nombre_cliente TEXT,
        sucursal TEXT,
        pedido_id TEXT,
        categoria TEXT NOT NULL DEFAULT 'otro',
        descripcion TEXT,
        estado TEXT NOT NULL DEFAULT 'nueva',
        resuelta_por TEXT,
        actualizado TIMESTAMPTZ DEFAULT NOW()
      );
    `);
    logger.info("Base de datos inicializada correctamente");
  } catch (err) {
    logger.error("Error inicializando DB: " + err.message);
    throw err;
  } finally {
    client.release();
  }
}

// ── PEDIDOS ──────────────────────────────────────────────────────────────────

async function guardarPedido(pedido) {
  await pool.query(`
    INSERT INTO pedidos (id, fecha, estado, telefono_cliente, nombre_cliente, sucursal, items, tipo, direccion, colonia, municipio, estado_direccion, codigo_postal, referencias, ubicacion_gps, cupon_codigo, descuento_porcentaje, descuento_monto, origen)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
    ON CONFLICT (id) DO UPDATE SET
      estado = EXCLUDED.estado,
      nombre_cliente = COALESCE(EXCLUDED.nombre_cliente, pedidos.nombre_cliente),
      sucursal = EXCLUDED.sucursal,
      items = EXCLUDED.items,
      ubicacion_gps = EXCLUDED.ubicacion_gps,
      actualizado = NOW()
  `, [
    pedido.id, pedido.fecha, pedido.estado, pedido.telefono_cliente, pedido.nombre_cliente || null,
    pedido.sucursal, JSON.stringify(pedido.items), pedido.tipo,
    pedido.direccion, pedido.colonia, pedido.municipio || null, pedido.estado_direccion || null, pedido.codigo_postal || null,
    pedido.referencias,
    pedido.ubicacion_gps ? JSON.stringify(pedido.ubicacion_gps) : null,
    // Cupon aplicado a este pedido (si el cliente dio uno valido) -- ver
    // src/utils/cupones.js. Null en los pedidos que no usan cupon (la
    // inmensa mayoria), sin romper nada de lo que ya existia.
    pedido.cupon_codigo || null,
    pedido.descuento_porcentaje || null,
    pedido.descuento_monto || null,
    // "bot" (default) para todo lo que ya existia -- "manual_sucursal" solo
    // para los que se crean desde el nuevo panel de "Generar link" (ver
    // crearPedidoManualYGenerarLink en whatsapp.js).
    pedido.origen || "bot",
  ]);
}

// NUEVO (26-sep-2026, pedido por Diego): rol "supervisor" -- ve varias
// sucursales combinadas (arreglo "sucursales"), a diferencia de "sucursal"
// (una sola, con ILIKE) y "gerente" (todas, sin filtro). El orden de
// revision importa: se checa "supervisor" primero porque ese rol tambien
// podria tener algo en el campo "sucursal" (no deberia, pero por seguridad
// no se usa para el si tiene "sucursales" asignadas).
async function obtenerPedidos(sucursal, rol, sucursales) {
  if ((rol === "supervisor" || rol === "administrativo") && Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM pedidos WHERE sucursal = ANY($1) ORDER BY fecha DESC LIMIT 200",
      [sucursales]
    );
    return rows;
  }
  let query = "SELECT * FROM pedidos ORDER BY fecha DESC LIMIT 200";
  let params = [];
  if (rol !== "gerente" && sucursal) {
    query = "SELECT * FROM pedidos WHERE sucursal ILIKE $1 ORDER BY fecha DESC LIMIT 200";
    params = [`%${sucursal}%`];
  }
  const { rows } = await pool.query(query, params);
  return rows;
}

// Busca el pedido mas reciente de un cliente que siga esperando pago (para el
// flujo de "reintentar pago" cuando una tarjeta es rechazada).
async function obtenerPedidoPendientePagoPorTelefono(telefono) {
  const { rows } = await pool.query(
    "SELECT * FROM pedidos WHERE telefono_cliente = $1 AND estado = 'pendiente_pago' ORDER BY fecha DESC LIMIT 1",
    [telefono]
  );
  return rows[0] || null;
}

// NUEVO (03-dic-2026, pedido por Diego: le preocupan las alertas falsas
// cuando alguien arma pedidos falsos sin intencion de pagar) -- cuenta
// cuantos pedidos de este telefono se cancelaron por falta de pago en las
// ultimas X horas. Un numero que se repite varias veces en el mismo dia ya
// no es un posible fallo aislado de Netpay (eso se ve una vez, no seguido) --
// mas probable es alguien jugando con el bot. Se usa en whatsapp.js para
// avisarle a Diego solo la primera vez (y una nota informativa a la 3a), en
// vez de un WhatsApp por cada pedido cancelado. Ver tambien
// contarPedidosCanceladosRecientes en el doc de riesgos de Telnet.
async function contarPedidosCanceladosRecientes(telefono, horas) {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS total FROM pedidos WHERE telefono_cliente = $1 AND estado = 'cancelado' AND fecha > NOW() - ($2 * INTERVAL '1 hour')`,
    [telefono, horas]
  );
  return rows[0]?.total || 0;
}

// Pedidos ya "pendiente" (confirmados/pagados, listos para preparar) que
// llevan mas de X minutos sin que nadie del restaurante los marque como
// "en_proceso" -- candidatos a cancelar automaticamente para no dejar al
// cliente esperando indefinidamente si el pedido se les paso por alto.
//
// CORREGIDO: el limite se cuenta desde pago_confirmado_en (cuando se
// confirmo el pago), no desde fecha (cuando se creo el pedido). Para
// pedidos que nunca pasan por pago (mostrador, telefono) pago_confirmado_en
// queda NULL y el COALESCE regresa a usar fecha, que sigue siendo correcto
// en esos casos.
async function obtenerPedidosPendientesVencidos(minutosLimite) {
  const { rows } = await pool.query(
    `SELECT * FROM pedidos WHERE estado = 'pendiente' AND COALESCE(pago_confirmado_en, fecha) < NOW() - ($1 * INTERVAL '1 minute')`,
    [minutosLimite]
  );
  return rows;
}

async function actualizarEstadoPedido(id, estado) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET estado=$1, actualizado=NOW() WHERE id=$2 RETURNING *",
    [estado, id]
  );
  return rows[0] || null;
}

// Usar SOLO cuando se confirma un pago real (ej. webhook de Netpay
// sessionLink.paid) -- ademas de pasar el pedido a "pendiente", registra el
// momento exacto del pago en pago_confirmado_en para que el auto-cancelador
// cuente sus 15 min desde ahi y no desde la creacion del pedido.
// Guarda el sessionId de Netpay para un pedido ya creado (el sessionId solo
// se conoce DESPUES de guardar el pedido, porque primero hay que crearlo
// para tener su id, que es la "referencia" que se le manda a Netpay). Ver
// src/utils/pago_respaldo.js -- se usa para poder consultar directamente
// con Netpay si el pago se completo, en caso de que su webhook nunca llegue.
async function guardarSessionNetpay(id, sessionId, checkoutId) {
  if (!sessionId) return;
  await pool.query("UPDATE pedidos SET netpay_session_id=$1, netpay_checkout_id=$2 WHERE id=$3", [sessionId, checkoutId || null, id]);
}

async function marcarPedidoPagado(id) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET estado='pendiente', pago_confirmado_en=NOW(), actualizado=NOW() WHERE id=$1 RETURNING *",
    [id]
  );
  return rows[0] || null;
}

// NUEVO (09-oct-2026, pedido por Diego): guarda el transactionId real de
// Netpay (y los ultimos 4 digitos de la tarjeta) para un pedido ya pagado.
// Se llama justo despues de marcarPedidoPagado(), en el webhook
// "sessionLink.paid" -- es el UNICO momento en que Netpay nos manda estos
// datos. Sin esto guardado no hay forma de reembolsar el pedido mas
// adelante (el endpoint de reembolso de Netpay pide este transactionId).
async function guardarTransaccionNetpay(id, transactionId, lastFourDigits) {
  if (!transactionId) return;
  await pool.query(
    "UPDATE pedidos SET netpay_transaction_id=$1, netpay_last_four=$2 WHERE id=$3",
    [transactionId, lastFourDigits || null, id]
  );
}

// Marca un pedido como reembolsado DESPUES de que Netpay confirmo el
// reembolso (ver reembolsarTransaccion en src/utils/netpay.js). No cambia
// "estado" a proposito -- el reembolso es independiente del flujo de
// cocina/entrega (un pedido ya "listo" o "cancelado" tambien se puede
// reembolsar), asi que se deja como una marca aparte.
async function marcarPedidoReembolsado(id) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET reembolsado_en=NOW(), actualizado=NOW() WHERE id=$1 RETURNING *",
    [id]
  );
  return rows[0] || null;
}

// Guarda el ID de la entrega creada en Uber Direct para un pedido, junto con el
// link de seguimiento que se le puede compartir al cliente.
async function guardarEntregaUber(pedidoId, { deliveryId, trackingUrl, estadoUber }) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET uber_delivery_id=$1, uber_tracking_url=$2, uber_estado=$3, actualizado=NOW() WHERE id=$4 RETURNING *",
    [deliveryId, trackingUrl || null, estadoUber || null, pedidoId]
  );
  return rows[0] || null;
}

// NUEVO (17-nov-2026, integracion Grupo Telnet): guarda el resultado de
// mandar (o intentar mandar) este pedido al POS de la sucursal -- ver
// src/utils/telnet_pos.js.
async function guardarResultadoTelnet(pedidoId, { telnetPedidoId, estatus, error }) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET telnet_pedido_id=$1, telnet_estatus=$2, telnet_error=$3, telnet_enviado_en=NOW(), actualizado=NOW() WHERE id=$4 RETURNING *",
    [telnetPedidoId || null, estatus || null, error || null, pedidoId]
  );
  return rows[0] || null;
}

// Actualiza solo el estatus de una entrega ya creada (para los webhooks de
// seguimiento: courier asignado, en camino, entregado, etc.)
async function actualizarEstadoUber(deliveryId, estadoUber) {
  const { rows } = await pool.query(
    "UPDATE pedidos SET uber_estado=$1, actualizado=NOW() WHERE uber_delivery_id=$2 RETURNING *",
    [estadoUber, deliveryId]
  );
  return rows[0] || null;
}

// Busca el pedido asociado a una entrega de Uber Direct (para relacionar los
// webhooks de seguimiento con el pedido correspondiente).
async function obtenerPedidoPorUberDeliveryId(deliveryId) {
  const { rows } = await pool.query(
    "SELECT * FROM pedidos WHERE uber_delivery_id = $1 LIMIT 1",
    [deliveryId]
  );
  return rows[0] || null;
}

// NUEVO (23-sep-2026, pedido por Diego): trae un pedido puntual por su id
// propio (no el telefono ni el id de Uber). Se usa para el boton "Reenviar
// link" del dashboard, donde Diego elige un pedido especifico de la lista.
async function obtenerPedidoPorId(id) {
  const { rows } = await pool.query(
    "SELECT * FROM pedidos WHERE id = $1 LIMIT 1",
    [id]
  );
  return rows[0] || null;
}

async function actualizarGPSPedido(telefono, ubicacion) {
  await pool.query(`
    UPDATE pedidos SET ubicacion_gps=$1, actualizado=NOW()
    WHERE telefono_cliente=$2 AND tipo='domicilio'
    AND fecha = (SELECT MAX(fecha) FROM pedidos WHERE telefono_cliente=$2 AND tipo='domicilio')
  `, [JSON.stringify(ubicacion), telefono]);
}

// ── CLIENTES (memoria de direccion para pedidos futuros) ──────────────────────
async function guardarClienteDireccion(telefono, datos) {
  await pool.query(`
    INSERT INTO clientes (telefono, nombre, direccion, colonia, municipio, estado_direccion, codigo_postal, lat, lng, maps_url, actualizado)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NOW())
    ON CONFLICT (telefono) DO UPDATE SET
      nombre = COALESCE(EXCLUDED.nombre, clientes.nombre),
      direccion = EXCLUDED.direccion,
      colonia = EXCLUDED.colonia,
      municipio = EXCLUDED.municipio,
      estado_direccion = EXCLUDED.estado_direccion,
      codigo_postal = EXCLUDED.codigo_postal,
      lat = EXCLUDED.lat,
      lng = EXCLUDED.lng,
      maps_url = EXCLUDED.maps_url,
      actualizado = NOW()
  `, [
    telefono,
    datos.nombre || null,
    datos.direccion || null,
    datos.colonia || null,
    datos.municipio || null,
    datos.estado_direccion || null,
    datos.codigo_postal || null,
    datos.lat || null,
    datos.lng || null,
    datos.maps_url || null,
  ]);
}

async function obtenerClientePorTelefono(telefono) {
  const { rows } = await pool.query("SELECT * FROM clientes WHERE telefono = $1", [telefono]);
  return rows[0] || null;
}

async function obtenerStatsPedidos() {
  const hoy = new Date().toISOString().split("T")[0];
  // NUEVO (06-oct-2026): se excluye "Sucursal de Prueba" -- es la sucursal
  // ficticia usada por la prueba diaria automatizada que paga un pedido real
  // en sandbox de Netpay para confirmar que el webhook de pagos sigue
  // llegando (ver src/webhook/test_diario.js). Esos pedidos se borran justo
  // despues de la prueba, pero por si alguno llegara a quedar atorado, mejor
  // que nunca aparezca mezclado en las estadisticas reales del negocio.
  const { rows } = await pool.query(`
    SELECT
      sucursal,
      COUNT(*) as total,
      COUNT(*) FILTER (WHERE fecha::date = $1::date) as hoy,
      COUNT(*) FILTER (WHERE estado = 'pendiente') as pendientes
    FROM pedidos
    WHERE sucursal <> 'Sucursal de Prueba'
    GROUP BY sucursal
    ORDER BY sucursal
  `, [hoy]);
  return rows;
}

// NUEVO (06-oct-2026, para la prueba diaria automatizada): borra un pedido
// por id. Se usa UNICAMENTE para limpiar el pedido de prueba despues de
// confirmar que el webhook de pago funciono -- nunca para pedidos reales
// (ver verificacion de sucursal en src/webhook/test_diario.js antes de
// llamar a esta funcion).
async function eliminarPedido(id) {
  await pool.query("DELETE FROM pedidos WHERE id = $1", [id]);
}

// ── RESERVACIONES ─────────────────────────────────────────────────────────────

async function guardarReservacion(reservacion) {
  await pool.query(`
    INSERT INTO reservaciones (id, fecha_registro, estado, telefono_cliente, nombre, fecha, hora, personas, sucursal)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
  `, [
    reservacion.id, reservacion.fecha_registro, reservacion.estado,
    reservacion.telefono_cliente, reservacion.nombre, reservacion.fecha,
    reservacion.hora, reservacion.personas, reservacion.sucursal
  ]);
}

async function obtenerReservaciones(sucursal, rol, sucursales) {
  if ((rol === "supervisor" || rol === "administrativo") && Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM reservaciones WHERE sucursal = ANY($1) ORDER BY fecha_registro DESC LIMIT 200",
      [sucursales]
    );
    return rows;
  }
  let query = "SELECT * FROM reservaciones ORDER BY fecha_registro DESC LIMIT 200";
  let params = [];
  if (rol !== "gerente" && sucursal) {
    query = "SELECT * FROM reservaciones WHERE sucursal ILIKE $1 ORDER BY fecha_registro DESC LIMIT 200";
    params = [`%${sucursal}%`];
  }
  const { rows } = await pool.query(query, params);
  return rows;
}

async function actualizarEstadoReservacion(id, estado) {
  const { rows } = await pool.query(
    "UPDATE reservaciones SET estado=$1, actualizado=NOW() WHERE id=$2 RETURNING *",
    [estado, id]
  );
  return rows[0] || null;
}

// ── CONVERSACIONES ────────────────────────────────────────────────────────────

async function obtenerHistorial(telefono) {
  const { rows } = await pool.query(
    "SELECT historial FROM conversaciones WHERE telefono=$1",
    [telefono]
  );
  return rows[0]?.historial || [];
}

async function guardarHistorial(telefono, historial) {
  // Limitar a 12 mensajes (6 turnos) para no crecer indefinidamente
  const historialLimitado = historial.slice(-12);
  await pool.query(`
    INSERT INTO conversaciones (telefono, historial, actualizado)
    VALUES ($1, $2, NOW())
    ON CONFLICT (telefono) DO UPDATE SET
      historial = $2,
      actualizado = NOW()
  `, [telefono, JSON.stringify(historialLimitado)]);
}

// ── ESTADO DE PEDIDOS EN CURSO ───────────────────────────────────────────────

async function guardarEstadoPedido(telefono, estado) {
  const key = telefono + "_estado";
  // _ts marca cuando se guardo este estado, para poder detectar conversaciones
  // abandonadas (ej. cliente nunca respondio) y no confundir un mensaje nuevo
  // de horas despues con la respuesta que se estaba esperando.
  const valor = JSON.stringify({ ...estado, _ts: Date.now() });
  await pool.query(
    "INSERT INTO conversaciones (telefono, historial, actualizado) VALUES ($1, $2::jsonb, NOW()) ON CONFLICT (telefono) DO UPDATE SET historial = $2::jsonb, actualizado = NOW()",
    [key, valor]
  );
}

async function obtenerEstadoPedido(telefono) {
  const key = telefono + "_estado";
  const { rows } = await pool.query(
    "SELECT historial FROM conversaciones WHERE telefono=$1",
    [key]
  );
  if (!rows[0]) return null;
  try {
    return rows[0].historial;
  } catch(e) { return null; }
}

async function eliminarEstadoPedido(telefono) {
  const key = telefono + "_estado";
  await pool.query("DELETE FROM conversaciones WHERE telefono=$1", [key]);
}

// ── SUCURSALES (editable desde el panel) ─────────────────────────────────────

async function obtenerSucursales() {
  const { rows } = await pool.query("SELECT * FROM sucursales ORDER BY nombre");
  return rows;
}

// NUEVO (17-nov-2026, integracion Telnet): pedidos.sucursal guarda el NOMBRE
// de la sucursal (no su id), igual que ya hacen obtenerPedidos()/USUARIOS en
// migrar_config_a_db.js -- esta funcion deja buscarla por ese mismo nombre
// para leer sus datos de Telnet (telnet_sucursal_id, telnet_terminal_tarjeta,
// telnet_activo) al momento de mandar un pedido. ILIKE por si hay diferencias
// de mayusculas/minusculas, igual que el resto del codigo que compara nombres
// de sucursal.
async function obtenerSucursalPorNombre(nombre) {
  if (!nombre) return null;
  const { rows } = await pool.query("SELECT * FROM sucursales WHERE nombre ILIKE $1 LIMIT 1", [nombre]);
  return rows[0] || null;
}

async function actualizarSucursal(id, campos) {
  // telnet_sucursal_id/telnet_terminal_tarjeta/telnet_activo: NUEVO (17-nov-2026,
  // integracion Grupo Telnet) -- ver el comentario junto a estas columnas en
  // initDB() para el detalle de por que existen.
  const permitidos = ["direccion", "telefono", "telefono_transferencia", "whatsapp", "horario_apertura", "horario_cierre", "activo", "telnet_sucursal_id", "telnet_terminal_tarjeta", "telnet_activo"];
  const sets = [];
  const values = [];
  let i = 1;
  for (const campo of permitidos) {
    if (campos[campo] !== undefined) {
      // telnet_sucursal_id es INTEGER -- si el campo del formulario llega
      // vacio ("", al borrar el numero) se guarda como NULL, nunca como
      // texto vacio (eso tronaria la columna numerica).
      let valor = campos[campo];
      if (campo === "telnet_sucursal_id") valor = valor === "" || valor === null ? null : Number(valor);
      if (campo === "telnet_terminal_tarjeta") valor = valor === "" ? null : valor;
      sets.push(`${campo} = $${i}`);
      values.push(valor);
      i++;
    }
  }
  if (sets.length === 0) return null;
  values.push(id);
  const { rows } = await pool.query(
    `UPDATE sucursales SET ${sets.join(", ")}, actualizado = NOW() WHERE id = $${i} RETURNING *`,
    values
  );
  return rows[0] || null;
}

async function insertarSucursalSiNoExiste(s) {
  await pool.query(`
    INSERT INTO sucursales (id, nombre, tipo, zona, direccion, telefono, telefono_transferencia, whatsapp, horario_apertura, horario_cierre)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
    ON CONFLICT (id) DO NOTHING
  `, [s.id, s.nombre, s.tipo, s.zona, s.direccion, s.telefono, s.telefono_transferencia, s.whatsapp, s.horario_apertura || null, s.horario_cierre || null]);
}

// Guarda las coordenadas de una sucursal (usado por el script de geocodificacion
// y, si en el futuro cambia la direccion de una sucursal, para re-geocodificarla).
async function actualizarCoordenadasSucursal(id, lat, lng) {
  await pool.query("UPDATE sucursales SET lat = $1, lng = $2, actualizado = NOW() WHERE id = $3", [lat, lng, id]);
}

// NUEVO (26-ago-2026, para certificacion Uber Direct): guarda los componentes
// de direccion de una sucursal (colonia/municipio/estado/CP), usado por
// scripts/backfill_direccion_sucursales.js. Mientras no se corra ese script,
// estas columnas quedan NULL y uber_direct.js sigue usando el texto completo
// de "direccion" (comportamiento identico al de antes, sin riesgo).
async function actualizarDireccionSucursal(id, { colonia, municipio, estado_direccion, codigo_postal }) {
  await pool.query(
    "UPDATE sucursales SET colonia=$1, municipio=$2, estado_direccion=$3, codigo_postal=$4, actualizado=NOW() WHERE id=$5",
    [colonia || null, municipio || null, estado_direccion || null, codigo_postal || null, id]
  );
}

// ── MENU (editable desde el panel) ───────────────────────────────────────────

async function obtenerMenu() {
  const { rows } = await pool.query("SELECT * FROM menu_items WHERE activo = TRUE ORDER BY categoria, orden, nombre");
  return rows;
}

// Para el panel de administracion: trae TODOS los platillos, activos e
// inactivos, para que se puedan ver y reactivar los que se "quitaron". La
// version de arriba (obtenerMenu) sigue usandose para el bot/agente de IA,
// que solo debe ver los platillos activos.
async function obtenerMenuAdmin() {
  const { rows } = await pool.query("SELECT * FROM menu_items ORDER BY categoria, orden, nombre");
  return rows;
}

async function crearItemMenu({ categoria, nombre, precio, descripcion, orden }) {
  const { rows } = await pool.query(`
    INSERT INTO menu_items (categoria, nombre, precio, descripcion, orden)
    VALUES ($1,$2,$3,$4,$5) RETURNING *
  `, [categoria, nombre, precio, descripcion || "", orden || 0]);
  return rows[0];
}

async function actualizarItemMenu(id, campos) {
  // telnet_clave_producto: NUEVO (17-nov-2026, integracion Grupo Telnet) --
  // ver el comentario junto a esta columna en initDB().
  const permitidos = ["categoria", "nombre", "precio", "descripcion", "orden", "activo", "telnet_clave_producto"];
  const sets = [];
  const values = [];
  let i = 1;
  for (const campo of permitidos) {
    if (campos[campo] !== undefined) {
      let valor = campos[campo];
      if (campo === "telnet_clave_producto" && valor === "") valor = null;
      sets.push(`${campo} = $${i}`);
      values.push(valor);
      i++;
    }
  }
  if (sets.length === 0) return null;
  values.push(id);
  const { rows } = await pool.query(
    `UPDATE menu_items SET ${sets.join(", ")}, actualizado = NOW() WHERE id = $${i} RETURNING *`,
    values
  );
  return rows[0] || null;
}

async function eliminarItemMenu(id) {
  await pool.query("UPDATE menu_items SET activo = FALSE WHERE id = $1", [id]);
}

// ── USUARIOS DEL DASHBOARD (editable desde el panel, solo gerente) ──────────

async function obtenerUsuariosDashboard() {
  const { rows } = await pool.query(
    "SELECT usuario, sucursal, sucursales, rol, actualizado FROM dashboard_usuarios ORDER BY rol DESC, usuario"
  );
  return rows; // nunca se devuelve la columna password
}

async function obtenerUsuarioDashboardPorUsuario(usuario) {
  const { rows } = await pool.query(
    "SELECT * FROM dashboard_usuarios WHERE usuario = $1",
    [usuario.toLowerCase()]
  );
  return rows[0] || null;
}

async function crearUsuarioDashboard({ usuario, password, sucursal, rol, sucursales }) {
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(`
    INSERT INTO dashboard_usuarios (usuario, password, sucursal, rol, sucursales)
    VALUES ($1,$2,$3,$4,$5) RETURNING usuario, sucursal, sucursales, rol, actualizado
  `, [usuario.toLowerCase(), hash, sucursal || null, rol || "sucursal", Array.isArray(sucursales) && sucursales.length ? sucursales : null]);
  return rows[0];
}

async function actualizarPasswordUsuarioDashboard(usuario, password) {
  const hash = await bcrypt.hash(password, 10);
  const { rows } = await pool.query(
    "UPDATE dashboard_usuarios SET password = $1, actualizado = NOW() WHERE usuario = $2 RETURNING usuario, sucursal, rol, actualizado",
    [hash, usuario.toLowerCase()]
  );
  return rows[0] || null;
}

async function eliminarUsuarioDashboard(usuario) {
  await pool.query("DELETE FROM dashboard_usuarios WHERE usuario = $1", [usuario.toLowerCase()]);
}

async function insertarUsuarioDashboardSiNoExiste(u) {
  const hash = await bcrypt.hash(u.password, 10);
  await pool.query(`
    INSERT INTO dashboard_usuarios (usuario, password, sucursal, rol)
    VALUES ($1,$2,$3,$4)
    ON CONFLICT (usuario) DO NOTHING
  `, [u.usuario.toLowerCase(), hash, u.sucursal || null, u.rol || "sucursal"]);
}

// ── CUPONES (campañas de descuento, editable desde el panel) ────────────────
// El codigo se guarda siempre en MAYUSCULAS para que la comparacion no
// dependa de como lo haya escrito el cliente por WhatsApp ("desc10" ==
// "DESC10"). Ver src/utils/cupones.js para la logica de validacion
// (vigencia, limite de usos) que usa estas funciones.

async function obtenerCupones() {
  const { rows } = await pool.query("SELECT * FROM cupones ORDER BY creado DESC");
  return rows;
}

async function obtenerCuponPorCodigo(codigo) {
  const { rows } = await pool.query("SELECT * FROM cupones WHERE codigo = $1", [(codigo || "").toUpperCase()]);
  return rows[0] || null;
}

async function crearCupon({ codigo, porcentaje, fecha_inicio, fecha_fin, usos_maximos }) {
  const { rows } = await pool.query(`
    INSERT INTO cupones (codigo, porcentaje, fecha_inicio, fecha_fin, usos_maximos)
    VALUES ($1,$2,$3,$4,$5) RETURNING *
  `, [codigo.toUpperCase(), porcentaje, fecha_inicio || null, fecha_fin || null, usos_maximos || null]);
  return rows[0];
}

async function actualizarCupon(codigo, campos) {
  const permitidos = ["porcentaje", "fecha_inicio", "fecha_fin", "usos_maximos", "activo"];
  const sets = [];
  const values = [];
  let i = 1;
  for (const campo of permitidos) {
    if (campos[campo] !== undefined) {
      // Campos de fecha/numero opcionales: un string vacio desde el formulario
      // debe guardarse como NULL ("sin fecha limite"/"sin tope de usos"), no
      // como el string "" (que Postgres rechazaria para DATE/INTEGER).
      sets.push(`${campo} = $${i}`);
      values.push(campos[campo] === "" ? null : campos[campo]);
      i++;
    }
  }
  if (sets.length === 0) return null;
  values.push(codigo.toUpperCase());
  const { rows } = await pool.query(
    `UPDATE cupones SET ${sets.join(", ")}, actualizado = NOW() WHERE codigo = $${i} RETURNING *`,
    values
  );
  return rows[0] || null;
}

// Se llama solo cuando un pedido con este cupon se llega a CREAR (no exige
// que el pago se complete despues). Es una decision deliberada para
// mantener el sistema simple: el limite de usos protege contra que el
// codigo se reparta/comparta de mas, no es un control financiero exacto.
async function incrementarUsoCupon(codigo) {
  await pool.query(
    "UPDATE cupones SET usos_actuales = usos_actuales + 1, actualizado = NOW() WHERE codigo = $1",
    [(codigo || "").toUpperCase()]
  );
}

// ── QUEJAS (seguimiento de quejas de clientes) ──────────────────────────────

async function guardarQueja(queja) {
  await pool.query(`
    INSERT INTO quejas (id, fecha, telefono_cliente, nombre_cliente, sucursal, pedido_id, categoria, descripcion, estado, resuelta_por)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
  `, [
    queja.id, queja.fecha, queja.telefono_cliente, queja.nombre_cliente || null,
    queja.sucursal || null, queja.pedido_id || null, queja.categoria || "otro",
    queja.descripcion || null, queja.estado || "nueva", queja.resuelta_por || null,
  ]);
}

async function obtenerQuejas(sucursal, rol, sucursales) {
  if ((rol === "supervisor" || rol === "administrativo") && Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM quejas WHERE sucursal = ANY($1) ORDER BY fecha DESC LIMIT 200",
      [sucursales]
    );
    return rows;
  }
  let query = "SELECT * FROM quejas ORDER BY fecha DESC LIMIT 200";
  let params = [];
  if (rol !== "gerente" && sucursal) {
    query = "SELECT * FROM quejas WHERE sucursal ILIKE $1 ORDER BY fecha DESC LIMIT 200";
    params = [`%${sucursal}%`];
  }
  const { rows } = await pool.query(query, params);
  return rows;
}

// Usado por el boton "Marcar como resuelta" del dashboard -- resuelta_por
// siempre queda "staff" aqui, para distinguirla de las que el propio agente
// de IA ya resolvio solo (ver whatsapp.js).
async function marcarQuejaResuelta(id) {
  const { rows } = await pool.query(
    "UPDATE quejas SET estado='resuelta', resuelta_por='staff', actualizado=NOW() WHERE id=$1 RETURNING *",
    [id]
  );
  return rows[0] || null;
}

// Referencia best-effort para vincular una queja con el pedido mas reciente
// de ese telefono (de cualquier estado, a diferencia de
// obtenerPedidoPendientePagoPorTelefono que solo busca los que siguen
// esperando pago). No bloquea el registro de la queja si no encuentra nada.
async function obtenerPedidoMasRecientePorTelefono(telefono) {
  const { rows } = await pool.query(
    "SELECT * FROM pedidos WHERE telefono_cliente = $1 ORDER BY fecha DESC LIMIT 1",
    [telefono]
  );
  return rows[0] || null;
}

// ── REPORTES (rango de fechas, sin el LIMIT 200 que usa el dashboard normal
// -- solo las usa el reporte de Excel del gerente, ver dashboard.js) ───────

// "sucursales" aqui es un FILTRO OPCIONAL que el gerente elige al pedir el
// reporte (ver selector de sucursales en el dashboard) -- no un permiso de
// acceso como en obtenerPedidos/obtenerQuejas/obtenerReservaciones (los
// reportes son solo para gerente, que ya puede ver todo). Vacio/omitido =
// todas las sucursales, igual que antes.
async function obtenerPedidosPorRango(desde, hasta, sucursales) {
  if (Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM pedidos WHERE fecha >= $1 AND fecha < $2 AND sucursal = ANY($3) ORDER BY fecha ASC",
      [desde, hasta, sucursales]
    );
    return rows;
  }
  const { rows } = await pool.query(
    "SELECT * FROM pedidos WHERE fecha >= $1 AND fecha < $2 ORDER BY fecha ASC",
    [desde, hasta]
  );
  return rows;
}

async function obtenerQuejasPorRango(desde, hasta, sucursales) {
  if (Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM quejas WHERE fecha >= $1 AND fecha < $2 AND sucursal = ANY($3) ORDER BY fecha ASC",
      [desde, hasta, sucursales]
    );
    return rows;
  }
  const { rows } = await pool.query(
    "SELECT * FROM quejas WHERE fecha >= $1 AND fecha < $2 ORDER BY fecha ASC",
    [desde, hasta]
  );
  return rows;
}

// Se filtra por fecha_registro (cuando se hizo la reservacion), no por la
// fecha de la reservacion en si (esa se guarda como texto libre, ej. "15 de
// octubre", no como fecha real -- no se puede filtrar de forma confiable).
async function obtenerReservacionesPorRango(desde, hasta, sucursales) {
  if (Array.isArray(sucursales) && sucursales.length) {
    const { rows } = await pool.query(
      "SELECT * FROM reservaciones WHERE fecha_registro >= $1 AND fecha_registro < $2 AND sucursal = ANY($3) ORDER BY fecha_registro ASC",
      [desde, hasta, sucursales]
    );
    return rows;
  }
  const { rows } = await pool.query(
    "SELECT * FROM reservaciones WHERE fecha_registro >= $1 AND fecha_registro < $2 ORDER BY fecha_registro ASC",
    [desde, hasta]
  );
  return rows;
}

// ── ENSAMBLADOR: config completa (para uso futuro del agente de IA) ────────

async function obtenerConfiguracionRestaurante(estaticos) {
  const sucursales = await obtenerSucursales();
  const menuRows = await obtenerMenu();
  const menu = {};
  for (const item of menuRows) {
    if (!menu[item.categoria]) menu[item.categoria] = [];
    menu[item.categoria].push({
      nombre: item.nombre,
      precio: Number(item.precio),
      descripcion: item.descripcion,
    });
  }
  return {
    ...estaticos, // nombre, telefono_principal, horario_general, zonas_domicilio, promociones_generales, politicas
    sucursales: sucursales.map(s => ({
      id: s.id, nombre: s.nombre, tipo: s.tipo, zona: s.zona,
      direccion: s.direccion, telefono: s.telefono,
      telefono_transferencia: s.telefono_transferencia, whatsapp: s.whatsapp,
      horario_propio: s.horario_apertura ? { abre: s.horario_apertura, cierra: s.horario_cierre } : null,
      promociones_propias: [],
    })),
    menu,
  };
}

// ── SESIONES DEL DASHBOARD (13-oct-2026) ──────────────────────────────────────
// Ver el comentario junto a CREATE TABLE dashboard_sesiones en initDB() para
// el porque de este cambio (antes vivian solo en memoria, se perdian en
// cada redeploy).
async function crearSesionDB(token, { usuario, rol, sucursal, sucursales, expira }) {
  await pool.query(
    `INSERT INTO dashboard_sesiones (token, usuario, rol, sucursal, sucursales, expira, ultima_actividad)
     VALUES ($1,$2,$3,$4,$5,$6,NOW())`,
    [token, usuario, rol, sucursal || null, sucursales ? JSON.stringify(sucursales) : null, expira]
  );
}

async function obtenerSesionDB(token) {
  const { rows } = await pool.query("SELECT * FROM dashboard_sesiones WHERE token=$1", [token]);
  return rows[0] || null;
}

// Sesion "deslizante": se llama en CADA peticion valida para empujar la
// expiracion hacia adelante, asi una sesion en uso activo no se corta sola.
async function extenderSesionDB(token, nuevaExpira) {
  await pool.query("UPDATE dashboard_sesiones SET expira=$1, ultima_actividad=NOW() WHERE token=$2", [nuevaExpira, token]);
}

async function eliminarSesionDB(token) {
  await pool.query("DELETE FROM dashboard_sesiones WHERE token=$1", [token]);
}

async function eliminarSesionesVencidas() {
  await pool.query("DELETE FROM dashboard_sesiones WHERE expira < NOW()");
}

// Todas las sesiones NO vencidas -- auth.js filtra aqui por actividad
// reciente para armar la lista de "quien tiene el dashboard abierto ahora".
async function obtenerTodasSesionesDB() {
  const { rows } = await pool.query("SELECT * FROM dashboard_sesiones WHERE expira > NOW()");
  return rows;
}

module.exports = {
  initDB,
  guardarEstadoPedido,
  obtenerEstadoPedido,
  eliminarEstadoPedido,
  guardarPedido,
  obtenerPedidos,
  obtenerPedidoPendientePagoPorTelefono,
  contarPedidosCanceladosRecientes,
  obtenerPedidosPendientesVencidos,
  actualizarEstadoPedido,
  marcarPedidoPagado,
  guardarSessionNetpay,
  guardarTransaccionNetpay,
  marcarPedidoReembolsado,
  crearSesionDB,
  obtenerSesionDB,
  extenderSesionDB,
  eliminarSesionDB,
  eliminarSesionesVencidas,
  obtenerTodasSesionesDB,
  actualizarGPSPedido,
  guardarClienteDireccion,
  obtenerClientePorTelefono,
  guardarEntregaUber,
  actualizarEstadoUber,
  obtenerPedidoPorUberDeliveryId,
  guardarResultadoTelnet,
  obtenerPedidoPorId,
  obtenerStatsPedidos,
  eliminarPedido,
  guardarReservacion,
  obtenerReservaciones,
  actualizarEstadoReservacion,
  obtenerHistorial,
  guardarHistorial,
  // Panel de administracion
  obtenerSucursales,
  obtenerSucursalPorNombre,
  actualizarSucursal,
  insertarSucursalSiNoExiste,
  actualizarCoordenadasSucursal,
  actualizarDireccionSucursal,
  obtenerMenu,
  obtenerMenuAdmin,
  crearItemMenu,
  actualizarItemMenu,
  eliminarItemMenu,
  obtenerUsuariosDashboard,
  obtenerUsuarioDashboardPorUsuario,
  crearUsuarioDashboard,
  actualizarPasswordUsuarioDashboard,
  eliminarUsuarioDashboard,
  insertarUsuarioDashboardSiNoExiste,
  obtenerConfiguracionRestaurante,
  // Cupones de descuento
  obtenerCupones,
  obtenerCuponPorCodigo,
  crearCupon,
  actualizarCupon,
  incrementarUsoCupon,
  // Quejas de clientes
  guardarQueja,
  obtenerQuejas,
  marcarQuejaResuelta,
  obtenerPedidoMasRecientePorTelefono,
  // Reportes
  obtenerPedidosPorRango,
  obtenerQuejasPorRango,
  obtenerReservacionesPorRango,
};
