// src/webhook/whatsapp.js
const express = require("express");
const router = express.Router();
const twilioLib = require("twilio");
const { procesarMensaje, detectarSucursalPorZona, buscarPlatillo } = require("../agent/agente");
const logger = require("../utils/logger");
const db = require("../db/database");
const { validarDireccion, calcularDistanciaKm, geocodificarInverso } = require("../utils/geocoding");
const { generarLinkPago } = require("../utils/netpay");
const { estaAbierto, textoHorario } = require("../utils/horario");
const { validarCupon, calcularDescuento } = require("../utils/cupones");
const { notificarDueno, notificarDuenoPedido } = require("../utils/alertas");
// NUEVO (17-nov-2026, pedido por Diego): mandar el pedido al POS de Grupo
// Telnet en cuanto queda confirmado SIN pasar por Netpay -- pedidos de
// sucursal (se pagan en persona) y el caso raro de un pedido a domicilio
// con cupón de 100% (no hay nada que cobrar con tarjeta). Los pedidos a
// domicilio que SI se pagan con tarjeta se mandan desde webhook_netpay.js,
// hasta que Netpay confirme el pago. Ver telnet_pos.js.
const { enviarPedidoATelnet } = require("../utils/telnet_pos");
// DESACTIVADO (07-oct-2026, decision de Diego): la consulta de respaldo
// (pago_respaldo.js) se probo contra un pago real confirmado y NINGUNA de
// las rutas candidatas de Netpay funciono (todas dieron 404) -- no hay
// documentacion publica del endpoint correcto para consultar el estatus de
// una sesion de pago, y adivinar no funciono. Diego decidio no dejarla
// activa mientras no funcione de verdad ("si no funciona no tiene caso de
// que lo implementemos"). El codigo se deja completo (no se borra) por si
// Netpay confirma el endpoint correcto mas adelante -- solo se dejaron de
// llamar las 4 lineas de programarRevisionRespaldo() mas abajo. El endpoint
// de diagnostico /test-diario/consultar-respaldo sigue activo para volver a
// probar sin tener que reactivar nada de esto.
// const { programarRevisionRespaldo } = require("../utils/pago_respaldo");

function getTwilioClient() {
  return require("twilio")(process.env.TWILIO_ACCOUNT_SID, process.env.TWILIO_AUTH_TOKEN);
}

// ── VALIDACION DE FIRMA TWILIO ────────────────────────────────────────────────
// Verifica que la peticion realmente viene de Twilio y no es falsificada
function validarFirmaTwilio(req, res, next) {
  // En desarrollo local sin HTTPS publico, permitir saltar validacion
  if (process.env.SKIP_TWILIO_VALIDATION === "true") {
    return next();
  }

  const firmaTwilio = req.headers["x-twilio-signature"];
  const authToken = process.env.TWILIO_AUTH_TOKEN;
  // CORREGIDO (06-oct-2026): ver comentario junto a DOMINIO_PUBLICO en
  // src/utils/netpay.js -- RAILWAY_PUBLIC_DOMAIN no es confiable cuando el
  // servicio tiene mas de un dominio conectado.
  const url = `https://${process.env.APP_PUBLIC_DOMAIN || process.env.RAILWAY_PUBLIC_DOMAIN}${req.originalUrl}`;

  if (!firmaTwilio) {
    logger.warn(`Webhook sin firma Twilio - posible peticion falsa. IP: ${req.ip}`);
    return res.status(403).send("Forbidden");
  }

  const esValida = twilioLib.validateRequest(authToken, firmaTwilio, url, req.body);

  if (!esValida) {
    logger.warn(`Firma Twilio invalida - peticion rechazada. IP: ${req.ip}`);
    return res.status(403).send("Forbidden");
  }

  next();
}

// ── LIMITE DE MENSAJES POR NUMERO ──────────────────────────────────────────────
// NUEVO (03-dic-2026, pedido por Diego: le preocupa el costo de OpenAI si
// alguien "juega" con el bot mandando muchos mensajes seguidos sin intencion
// real de pedir). Guarda, por numero, los timestamps de sus mensajes mas
// recientes -- vive solo en memoria (se reinicia si Railway redespliega), que
// esta bien porque esto es una proteccion contra abuso en el momento, no un
// registro que necesite sobrevivir un reinicio.
const VENTANA_LIMITE_MENSAJES_MS = 10 * 60 * 1000; // 10 minutos
// CORREGIDO (03-dic-2026, Diego probo el bot y en 2 minutos de conversacion
// normal -- pidiendo info del menu, preguntando, pidiendo sugerencias -- ya
// habia mandado mas de 20 mensajes): 20 en 10 minutos SI se puede alcanzar
// con una conversacion real y rapida, asi que se subio a 60 -- un cliente
// muy platicador en una racha sostenida de 10 minutos seguidos dificilmente
// llega ahi, pero alguien mandando mensajes cada 1-2 segundos sin parar (un
// script o un flood real) lo alcanza en un par de minutos. De cualquier
// forma el costo real de OpenAI por mensaje es minimo (gpt-4o-mini, unos
// $0.0006 USD por mensaje en promedio) -- este limite es mas para frenar un
// flood sostenido de cientos de mensajes que para cuidar centavos.
const MAX_MENSAJES_EN_VENTANA = 60;
const mensajesRecientesPorTelefono = new Map(); // telefono -> [timestamps]
const avisoLimiteEnviado = new Set(); // a quien ya se le aviso "bajale la velocidad" en esta racha

// Regresa true si este numero ya se paso del limite -- y de paso registra el
// mensaje actual. Se cuenta CUALQUIER mensaje que llegue al webhook (texto,
// ubicacion, audio/foto), no solo los que le toca contestar la IA, porque
// cada uno igual genera una respuesta nuestra por WhatsApp.
function excedioLimiteDeMensajes(telefono) {
  const ahora = Date.now();
  const timestamps = (mensajesRecientesPorTelefono.get(telefono) || []).filter(
    (t) => ahora - t < VENTANA_LIMITE_MENSAJES_MS
  );
  timestamps.push(ahora);
  mensajesRecientesPorTelefono.set(telefono, timestamps);
  if (timestamps.length <= MAX_MENSAJES_EN_VENTANA) {
    avisoLimiteEnviado.delete(telefono); // ya volvio a estar dentro del limite -- se le puede volver a avisar si se pasa otra vez
    return false;
  }
  return true;
}

// ── Detecta confirmacion simple ───────────────────────────────────────────────
function esConfirmacion(texto) {
  const t = texto.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  // Negaciones — NO es confirmacion
  if (/\b(no quiero|prefiero otra|cambia|ninguna|otra sucursal)\b/.test(t)) return false;
  // Palabras que parecen confirmacion pero NO lo son
  if (/^(gracias|adios|bye|hasta luego|de nada|con gusto|perfecto gracias|ok gracias|listo gracias|muchas gracias|thank)/.test(t)) return false;
  // Confirmacion explicita — incluye typos comunes
  if (/\b(si|sí|ok|dale|va|claro|adelante|andale|orale|correcto|sale|ahi|esa|de ahi|desde ahi)\b/.test(t) && t.length <= 40) return true;
  // "si, esa sucursa esta bien" — patron: empieza con si/ok + menciona sucursal
  if (/^(si|ok|dale|claro|va)/.test(t) && t.length <= 50) return true;
  return false;
}

// ── Detecta si el cliente quiere reintentar un pago rechazado ─────────────────
// Tolerante a errores de tecleo comunes (ej. "reitentar" en vez de "reintentar")
// -- en vez de exigir la frase exacta, busca "pago" combinado con alguna palabra
// relacionada a intentar de nuevo.
function esReintentarPago(texto) {
  const t = texto.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
  if (/\b(otra tarjeta|nuevo link|reenviar link|manda(me)? el link|mandar link|nueva tarjeta)\b/.test(t)) return true;
  const mencionaPago = /\bpago\b|\bpagar\b/.test(t);
  const mencionaReintento = t.includes("tent") /* intentar, reintentar, reitentar, etc. */ || /\bde nuevo\b|\botra vez\b/.test(t);
  return mencionaPago && mencionaReintento;
}

// ── Detecta si el mensaje pide domicilio ──────────────────────────────────────
function pideDomicilio(texto) {
  const t = texto.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return /\b(domicilio|a mi casa|a casa|delivery|me lo llevan|me traen|enviar|envio a)\b/.test(t);
}

// ── Detecta si el cliente pide factura ─────────────────────────────────────────
// CORREGIDO (31-ago-2026, reportado por Diego con captura real): la liga de
// facturacion vivia solo en el prompt de la IA, con instrucciones de
// "responde exactamente esto". En la practica, gpt-4o-mini no lo respetaba al
// pie de la letra -- envolvia la liga en formato Markdown [texto](url), que
// WhatsApp NO renderiza como link, asi que al cliente le aparecia como texto
// roto ("[https://...](https://...)"), pareciendo un error. La liga en si
// siempre fue la correcta. Para que esto nunca vuelva a fallar (sin depender
// de que el modelo copie bien un texto), el mensaje de facturacion ahora se
// manda tal cual desde el codigo en cuanto se detecta la peticion, sin pasar
// por la IA. El bloque de FACTURACION que sigue en agente.js se deja como
// respaldo, por si el cliente lo pide con palabras que este detector no cubra.
function esPeticionFactura(texto) {
  const t = texto.toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "");
  return /factur|\bcfdi\b/.test(t);
}

const MENSAJE_FACTURACION = `Puedes generar tu factura directamente aquí:
🧾 https://externo.grupotelnet.com.mx:9308/facturar/

Ten a la mano:
• Foto de tu nota o ticket de compra
• RFC o Constancia de Situación Fiscal
• Nombre o Razón Social
• Código Postal fiscal
• Régimen Fiscal

Si tienes algún problema para generarla ahí, contáctanos por WhatsApp: 56 1109 7561

¿Hay algo más en que te pueda ayudar?`;

// ── Detecta si el mensaje tiene una direccion ─────────────────────────────────
function tieneDireccion(texto) {
  if (/\b(calle|avenida|av[. ]|col[. ]|colonia|blvd|calzada|privada|cerrada|circuito|fracc|\d{5})\b/i.test(texto)) {
    return true;
  }
  // Respaldo: direcciones reales a veces no usan ninguna de esas palabras
  // (ej. "20 de tenayuca 134, arbolillo, Gustavo a Madero"). Un numero + coma
  // es tipico del patron "calle numero, colonia, municipio".
  return /\d/.test(texto) && texto.includes(",");
}

const RADIO_ENTREGA_KM = 5;

// Cruza la lista estatica de sucursales (config/restaurante.js -- nombres,
// zonas de domicilio) con el estado "activo" que vive en la base de datos
// (editable desde el panel). Una sucursal desactivada temporalmente (ej.
// porque tiene un menu distinto) deja de ofrecerse/asignarse, sin tener que
// tocar codigo ni el archivo de configuracion.
async function obtenerSucursalesActivas() {
  const restaurante = require("../../config/restaurante");
  const sucursalesDB = await db.obtenerSucursales();
  const activos = new Set(sucursalesDB.filter(s => s.activo !== false).map(s => s.nombre));
  return restaurante.sucursales.filter(s => activos.has(s.nombre));
}

function listaNombres(sucursales) {
  return sucursales.map(s => s.nombre).join(", ");
}

// NUEVO (31-ago-2026, pedido por Diego): antes el bot era muy estricto y no
// aceptaba modificaciones a los platillos (ej. "sin pepino", "cambia el
// salmon por atun"). Ahora la IA puede capturar esa peticion en el campo
// "modificaciones" de cada item (ver agente.js). Esta funcion reemplaza las
// varias normalizaciones sueltas que corregian nombre/precio contra el
// indice real del menu -- todas reconstruian el objeto del item desde cero y
// por eso perdian el campo "modificaciones" si no se preservaba a proposito.
function normalizarItemsPedido(items) {
  return (items || []).map(i => {
    const real = buscarPlatillo(i.nombre);
    const base = real ? { nombre: real.nombre, precio: real.precio, cantidad: i.cantidad || 1 } : i;
    return i.modificaciones ? { ...base, modificaciones: i.modificaciones } : base;
  });
}

// Arma la linea de texto de un item para los mensajes de confirmacion,
// incluyendo la modificacion si el cliente pidio alguna -- sin esto, aunque
// la IA la capturara, ni el cliente ni (mas importante) la cocina se
// enteraban de que el platillo debia prepararse distinto.
function formatearItemTexto(i) {
  const base = `${i.cantidad || 1}x ${i.nombre} ($${i.precio})`;
  return i.modificaciones ? `${base} — ${i.modificaciones}` : base;
}

// NUEVO (21-sep-2026, pedido por Diego): cupones de descuento. Valida (si el
// cliente dio uno) el codigo contra la base de datos y calcula cuanto
// descuento le toca sobre el total. Un codigo invalido/expirado/agotado NO
// bloquea el pedido -- se avisa al cliente y el pedido sigue a precio
// completo, igual que cuando un platillo no se encuentra en el menu.
async function resolverCuponPedido(telefono, codigoCupon, totalBase) {
  if (!codigoCupon) return { cupon: null, descuentoMonto: 0 };
  const resultado = await validarCupon(codigoCupon);
  if (!resultado.valido) {
    logger.info(`Cupón inválido para ${telefono}: ${resultado.motivo}`);
    await enviarMensaje(telefono, `⚠️ ${resultado.motivo} Tu pedido continúa sin el descuento.`);
    return { cupon: null, descuentoMonto: 0 };
  }
  const descuentoMonto = calcularDescuento(totalBase, resultado.cupon.porcentaje);
  logger.info(`Cupón "${resultado.cupon.codigo}" aplicado para ${telefono}: -$${descuentoMonto} (${resultado.cupon.porcentaje}% de $${totalBase})`);
  return { cupon: resultado.cupon, descuentoMonto };
}

// NUEVO (23-sep-2026, reportado por Diego): cuando un pedido a domicilio
// llega por ubicacion GPS y Google no logra resolver colonia/municipio/
// estado/CP (ver geocodificarInverso en geocoding.js), esos campos quedan
// vacios -- y Netpay EXIGE ciudad, estado y codigo postal no vacios para
// generar el link de pago (ver validarBilling en netpay.js), asi que sin
// esto el pedido se quedaria sin poder pagarse igual que antes, solo que
// con un error distinto ("Ciudad no puede estar vacia" en vez del error de
// parentesis que ya se corrigio). Como respaldo, se usa la direccion de la
// PROPIA SUCURSAL asignada (ya geocodificada en el panel de administracion)
// -- es geograficamente razonable porque el cliente esta cerca de ahi, y
// evita bloquear el pago. Esto NO cambia lo que se guarda como direccion
// real del pedido (pedido.municipio/etc. pueden seguir en null) -- solo
// completa los datos que Netpay necesita para el checkout.
async function datosFacturacionConRespaldo(pedido) {
  if (pedido.municipio && pedido.estado_direccion && pedido.codigo_postal) {
    return { municipio: pedido.municipio, estadoDireccion: pedido.estado_direccion, codigoPostal: pedido.codigo_postal };
  }
  const sucursales = await db.obtenerSucursales();
  const sucursal = sucursales.find(s => s.nombre === pedido.sucursal);
  return {
    municipio: pedido.municipio || sucursal?.municipio || null,
    estadoDireccion: pedido.estado_direccion || sucursal?.estado_direccion || null,
    codigoPostal: pedido.codigo_postal || sucursal?.codigo_postal || null,
  };
}

// Arma las lineas de "Total" de los mensajes de confirmacion, mostrando el
// desglose (Subtotal/Descuento/Total) solo cuando de verdad se aplico un
// cupon -- si no hay descuento, se ve exactamente igual que antes.
function lineasTotal(totalBase, cupon, descuentoMonto) {
  if (!cupon || !descuentoMonto || descuentoMonto <= 0) return `Total: $${totalBase}`;
  const totalFinal = Math.round((totalBase - descuentoMonto) * 100) / 100;
  return `Subtotal: $${totalBase}\nDescuento (${cupon.codigo} -${Number(cupon.porcentaje)}%): -$${descuentoMonto}\nTotal: $${totalFinal}`;
}

// NUEVO (23-sep-2026, pedido por Diego): genera y manda un link de pago
// NUEVO para un pedido que ya existe y sigue en "pendiente_pago" -- comparte
// la misma logica de respaldo de facturacion/cupon que ya usaba CASO 0 (el
// cliente escribiendo "ya pague"/"reintentar"). Se saca a una funcion aparte
// y se exporta para que el boton "Reenviar link" del dashboard (ver
// dashboard.js) pueda usarla tambien, sin duplicar la logica de Netpay.
async function reenviarLinkPago(pedido) {
  const facturacionRespaldo = await datosFacturacionConRespaldo(pedido);
  const resultadoPago = await generarLinkPago({
    items: pedido.items,
    referencia: pedido.id,
    telefono: pedido.telefono_cliente,
    nombreCliente: pedido.nombre_cliente,
    direccion: pedido.direccion,
    colonia: pedido.colonia,
    municipio: facturacionRespaldo.municipio,
    estadoDireccion: facturacionRespaldo.estadoDireccion,
    codigoPostal: facturacionRespaldo.codigoPostal,
    // Si el pedido original ya tenia un cupon aplicado, el nuevo link debe
    // conservar el mismo descuento -- si no, el reintento cobraria precio
    // completo aunque el cliente ya haya "gastado" su cupon.
    descuentoMonto: pedido.descuento_monto ? Number(pedido.descuento_monto) : 0,
    cuponCodigo: pedido.cupon_codigo,
  });

  if (resultadoPago.exito) {
    await db.guardarSessionNetpay(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId);
    // programarRevisionRespaldo(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId); // desactivado 07-oct-2026, ver nota junto al require arriba
    await enviarMensaje(pedido.telefono_cliente,
      `💳 Aquí tienes un nuevo link de pago para tu pedido ${pedido.id}:\n${resultadoPago.linkPago}`
    );
    logger.info(`Nuevo link de pago generado (reintento) para ${pedido.id}`);
    return { exito: true, linkPago: resultadoPago.linkPago };
  }

  await enviarMensaje(pedido.telefono_cliente,
    `Tuvimos un problema generando tu nuevo link de pago. Te contactaremos en breve para ayudarte a completar el pago.`
  );
  logger.error(`Fallo generacion de link de pago (reintento) para ${pedido.id}: ${resultadoPago.error}`);
  notificarDuenoPedido(pedido, `🔴 Netpay falló al reintentar el link de pago.\n\nPedido: ${pedido.id}\nCliente: ${(pedido.telefono_cliente || "").replace("whatsapp:", "")}\nMotivo: ${resultadoPago.error}\n\nEl cliente ya intentó pagar antes y ahora está reintentando -- probablemente esté esperando respuesta.`);
  return { exito: false, error: resultadoPago.error };
}

// NUEVO (29-sep-2026, pedido por Diego): convierte un telefono capturado A
// MANO por la sucursal (ej. "5511097561", "55 1109 7561", "+52 55 1109
// 7561") al mismo formato que usa Twilio en los pedidos normales del bot
// ("whatsapp:+52XXXXXXXXXX"). Sin esto, el webhook de confirmacion de pago
// (ver webhook_netpay.js, evento "sessionLink.paid") no podria mandarle el
// aviso de "pago confirmado" a este cliente -- ese webhook es el MISMO para
// pedidos del bot y manuales, no distingue el origen.
function normalizarTelefonoManual(telefonoCrudo) {
  let digitos = String(telefonoCrudo || "").replace(/\D/g, "");
  if (digitos.length === 10) digitos = "52" + digitos;
  // Formato viejo de WhatsApp para celulares de Mexico (52 + 1 + 10 digitos,
  // 13 digitos en total) -- por si alguien lo copia de una conversacion vieja.
  else if (digitos.length === 13 && digitos.startsWith("521")) digitos = "52" + digitos.slice(3);
  if (!/^52\d{10}$/.test(digitos)) return null;
  return `whatsapp:+${digitos}`;
}

// NUEVO (29-sep-2026, pedido por Diego): permite que una sucursal registre
// un pedido a domicilio que ELLA tomo directamente (llamada, cliente que
// llego a preguntar, etc. -- no via la conversacion del bot) y genere su
// link de pago de Netpay.
// CORREGIDO (05-oct-2026, pedido por Diego): al probarlo, pidio que el link
// SI se le mande automatico al cliente por WhatsApp en cuanto se genera
// (como ya hace el bot para domicilio normal), en vez de solo mostrarlo en
// el panel para copiar -- se quita esa diferencia. El pedido queda guardado
// igual que cualquier otro (aparece en Pedidos, en Reportes, etc.) con
// origen="manual_sucursal" para distinguirlo de los que si paso por la
// conversacion del bot.
async function crearPedidoManualYGenerarLink({ telefono, nombreCliente, sucursal, items, direccionTexto, referencias }) {
  const telefonoFinal = normalizarTelefonoManual(telefono);
  if (!telefonoFinal) {
    return { exito: false, error: "El teléfono no es válido. Escríbelo a 10 dígitos (ej. 5511097561) o con +52." };
  }

  const itemsNormalizados = normalizarItemsPedido(items);
  const totalBase = itemsNormalizados.reduce((s, i) => s + (i.precio * (i.cantidad || 1)), 0);
  if (!itemsNormalizados.length || totalBase <= 0) {
    return { exito: false, error: "Agrega al menos un platillo con precio válido." };
  }

  if (!direccionTexto || !direccionTexto.trim()) {
    return { exito: false, error: "Escribe la dirección del cliente." };
  }
  // Misma validacion contra Google Maps que usa el bot (ver validarDireccion
  // en geocoding.js) -- si Google no reconoce la direccion, se rechaza aqui
  // mismo para que la sucursal la corrija, en vez de registrar un pedido con
  // una direccion que no existe o esta mal escrita.
  const geo = await validarDireccion(direccionTexto.trim());
  if (!geo.valida) {
    return { exito: false, error: "No encontramos esa dirección. Verifica calle, número, colonia y municipio, e intenta de nuevo." };
  }

  const pedido = {
    id: `PED-${Date.now()}`,
    fecha: new Date().toISOString(),
    estado: "pendiente_pago",
    telefono_cliente: telefonoFinal,
    nombre_cliente: nombreCliente || null,
    sucursal,
    items: itemsNormalizados,
    tipo: "domicilio",
    direccion: geo.direccion,
    colonia: geo.colonia || null,
    municipio: geo.municipio || null,
    estado_direccion: geo.estado || null,
    codigo_postal: geo.codigoPostal || null,
    referencias: referencias || null,
    ubicacion_gps: geo.coords ? { latitude: geo.coords.lat, longitude: geo.coords.lng, maps_url: geo.maps_url || null } : null,
    origen: "manual_sucursal",
  };

  await db.guardarPedido(pedido);
  logger.info(`Pedido manual creado por sucursal (${pedido.sucursal}): ${pedido.id}`);

  // Recordar esta direccion para el proximo pedido del mismo telefono, igual
  // que ya se hace para los pedidos que toma el bot (ver tabla "clientes").
  db.guardarClienteDireccion(telefonoFinal, {
    nombre: pedido.nombre_cliente,
    direccion: pedido.direccion,
    colonia: pedido.colonia,
    municipio: pedido.municipio,
    estado_direccion: pedido.estado_direccion,
    codigo_postal: pedido.codigo_postal,
    lat: pedido.ubicacion_gps?.latitude || null,
    lng: pedido.ubicacion_gps?.longitude || null,
    maps_url: pedido.ubicacion_gps?.maps_url || null,
  }).catch(e => logger.error("Error guardando direccion del cliente (pedido manual): " + e.message));

  const facturacionRespaldo = await datosFacturacionConRespaldo(pedido);
  const resultadoPago = await generarLinkPago({
    items: itemsNormalizados,
    referencia: pedido.id,
    telefono: telefonoFinal,
    nombreCliente: pedido.nombre_cliente,
    direccion: pedido.direccion,
    colonia: pedido.colonia,
    municipio: facturacionRespaldo.municipio,
    estadoDireccion: facturacionRespaldo.estadoDireccion,
    codigoPostal: facturacionRespaldo.codigoPostal,
  });

  if (!resultadoPago.exito) {
    logger.error(`Fallo generacion de link de pago (manual) para ${pedido.id}: ${resultadoPago.error}`);
    notificarDuenoPedido(pedido, `🔴 Netpay falló al generar un link de pago manual.\n\nPedido: ${pedido.id}\nSucursal: ${pedido.sucursal}\nMotivo: ${resultadoPago.error}\n\nEl pedido ya quedó registrado en el dashboard -- intenta "Reenviar link" desde ahí.`);
    return { exito: false, error: resultadoPago.error, pedidoId: pedido.id };
  }

  await db.guardarSessionNetpay(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId);
  // programarRevisionRespaldo(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId); // desactivado 07-oct-2026, ver nota junto al require arriba

  // REVERTIDO (05-oct-2026, pedido por Diego): el envio automatico por
  // WhatsApp que se agrego aqui se quita -- se confirmo con logs reales de
  // Twilio que WhatsApp SIEMPRE rechaza ("Undelivered" a nivel Carrier
  // Network) un mensaje de texto libre iniciado por el negocio hacia un
  // numero que nunca le ha escrito al bot (no hay ventana de 24h abierta).
  // Como estos pedidos son EXACTAMENTE eso -- clientes que nunca hablaron
  // con el bot -- el envio automatico fallaria siempre. La solucion real
  // (una plantilla de mensaje aprobada por Meta) tiene un costo por mensaje
  // que Diego decidio no asumir por ahora. Se vuelve al diseño original: el
  // link se regresa en la respuesta para que el panel lo muestre con boton
  // de "copiar", y la sucursal se lo manda al cliente ella misma por el
  // medio que prefiera (eso si funciona siempre, sin depender de Twilio).
  logger.info(`Link de pago manual generado para ${pedido.id} (se muestra en el panel para copiar, no se manda por WhatsApp)`);

  return { exito: true, pedidoId: pedido.id, linkPago: resultadoPago.linkPago, direccionResuelta: pedido.direccion };
}

// Decide la sucursal final que atendera un domicilio, respetando un radio maximo
// de entrega. Mantiene el sistema de palabras clave (zonaSugerida) como primer
// intento -- solo busca alternativas si esa sucursal queda demasiado lejos.
async function resolverSucursalPorDistancia(zonaSugerida, coordsCliente) {
  // Sin coordenadas del cliente no hay forma de medir distancia -- se deja
  // pasar tal cual (mismo comportamiento que antes de este cambio).
  if (!coordsCliente) {
    return { sucursal: zonaSugerida, dentroDeRadio: true, cambio: false };
  }

  const sucursales = await db.obtenerSucursales();
  // CORREGIDO (04-dic-2026, hallazgo real con Diego -- pedidos llegando al
  // POS sin que el los mandara): antes este filtro solo revisaba "activo"
  // en la base de datos. Una sucursal interna/oculta (como "Sucursal de
  // Prueba", que a propósito NO está en config/restaurante.js para que un
  // cliente real jamás la pueda elegir por nombre o zona) se podía colar
  // AQUI si alguien le ponía coordenadas y la dejaba "Activa" en el panel
  // -- porque esta función (a diferencia de obtenerSucursalesActivas(), que
  // sí lo hace) nunca cruzaba contra la lista real de sucursales de
  // config/restaurante.js. Un cliente real compartiendo su ubicación GPS sí
  // podía terminar asignado ahí. Ahora se exige ademas que la sucursal
  // exista en esa lista -- misma protección que ya tenía el resto del flujo.
  const restaurante = require("../../config/restaurante");
  const nombresReales = new Set(restaurante.sucursales.map(s => s.nombre));
  const conCoords = sucursales.filter(s => s.lat && s.lng && s.activo !== false && nombresReales.has(s.nombre));

  // Si todavia no se ha corrido el script de geocodificacion de sucursales,
  // no hay con que comparar -- no bloquear pedidos por esto.
  if (conCoords.length === 0) {
    return { sucursal: zonaSugerida, dentroDeRadio: true, cambio: false };
  }

  const distanciaA = (s) => calcularDistanciaKm(coordsCliente.lat, coordsCliente.lng, Number(s.lat), Number(s.lng));

  if (zonaSugerida) {
    const sucursalAsignada = conCoords.find(s => s.nombre === zonaSugerida);
    if (sucursalAsignada) {
      const dist = distanciaA(sucursalAsignada);
      if (dist <= RADIO_ENTREGA_KM) {
        return { sucursal: zonaSugerida, dentroDeRadio: true, cambio: false };
      }
      logger.info(`${zonaSugerida} queda a ${dist.toFixed(1)} km del cliente (fuera del radio de ${RADIO_ENTREGA_KM} km). Buscando otra sucursal...`);
    }
  }

  // La sugerida por zona no existe o quedo fuera de rango -- buscar la mas
  // cercana entre TODAS las sucursales geocodificadas.
  let mejor = null, mejorDist = Infinity;
  for (const s of conCoords) {
    const d = distanciaA(s);
    if (d < mejorDist) { mejorDist = d; mejor = s; }
  }

  if (mejor && mejorDist <= RADIO_ENTREGA_KM) {
    return { sucursal: mejor.nombre, dentroDeRadio: true, cambio: mejor.nombre !== zonaSugerida };
  }

  return { sucursal: null, dentroDeRadio: false, cambio: false };
}

// ── Resuelve una direccion ya geocodificada (venga de texto validado con
// Google o de una ubicacion GPS compartida por WhatsApp + geocodificacion
// inversa) contra la sucursal mas cercana, y le pregunta al cliente cual
// prefiere. Compartida por CASO 2 (direccion escrita) y por el manejo de
// ubicacion en tiempo real (fallback cuando Google no reconoce lo escrito).
async function resolverDireccionYPreguntarSucursal(telefono, estadoBase, geoResult, zonaHint = null) {
  const dirFinal = geoResult.direccion;
  const zona = detectarSucursalPorZona(dirFinal) || zonaHint;
  const resolucion = await resolverSucursalPorDistancia(zona, geoResult.coords);

  if (!resolucion.dentroDeRadio) {
    await db.eliminarEstadoPedido(telefono); // limpiar estado para que el siguiente mensaje fluya normal con la IA
    await enviarMensaje(telefono,
      `Tu ubicación (${dirFinal}) queda fuera de nuestra zona de entrega a domicilio (radio de ${RADIO_ENTREGA_KM} km de cualquiera de nuestras sucursales). ¿Prefieres recoger tu pedido en alguna sucursal? Tenemos: ${listaNombres(await obtenerSucursalesActivas())}`
    );
    return;
  }

  await db.guardarEstadoPedido(telefono, {
    ...estadoBase,
    fase: "esperando_confirmacion_sucursal",
    sucursal_sugerida: resolucion.sucursal || null,
    direccion: dirFinal,
    colonia: geoResult.colonia || null,
    municipio: geoResult.municipio || null,
    estado_direccion: geoResult.estado || null,
    codigo_postal: geoResult.codigoPostal || null,
    coords: geoResult.coords || null,
    maps_url: geoResult.maps_url || null,
  });

  if (resolucion.sucursal) {
    logger.info(`Direccion resuelta: "${dirFinal}" -> Sucursal sugerida: ${resolucion.sucursal}${resolucion.cambio ? ` (zona detectada "${zona}" quedaba fuera de rango)` : ""}`);
    await enviarMensaje(telefono,
      `📍 Dirección confirmada: ${dirFinal}\n\nTu sucursal más cercana es *${resolucion.sucursal}* 🍣. ¿Te enviamos desde ahí o prefieres otra?`
    );
  } else {
    await enviarMensaje(telefono,
      `📍 Dirección confirmada: ${dirFinal}\n\n¿Cuál sucursal prefieres? Tenemos: ${listaNombres(await obtenerSucursalesActivas())}`
    );
  }
}

// ── Crea el pedido a domicilio y manda el link de pago ─────────────────────────
// CORREGIDO: antes, tanto CASO 2 como CASO 3 preguntaban "te enviamos desde ahi
// o prefieres otra?" incluso cuando el sistema ya habia determinado con certeza
// la sucursal mas cercana dentro del radio de entrega -- una pregunta de mas
// que solo agregaba friccion sin necesidad. Ahora, en cuanto se sabe la
// sucursal, se crea el pedido y se manda el link de pago directo (esta funcion,
// compartida por los 3 lugares que la necesitan: CASO 1, CASO 2 y CASO 3).
async function crearPedidoDomicilioYPedirPago(telefono, opts) {
  // Bloqueo por horario: aunque la IA ya deberia haber avisado que estamos
  // cerrados (ver bloqueCerrado en agente.js), esta es la validacion real
  // que evita que un pedido se registre y se cobre fuera de horario, sin
  // importar por que camino llego la conversacion hasta aqui.
  if (!estaAbierto()) {
    await enviarMensaje(telefono, `🔴 En este momento estamos cerrados. Nuestro horario es: ${textoHorario()}. ¡Te esperamos entonces! 🍣`);
    await db.eliminarEstadoPedido(telefono);
    return;
  }

  let items = opts.items && opts.items.length > 0
    ? opts.items
    : extraerItemsConPreciosReales(await db.obtenerHistorial(telefono));
  items = normalizarItemsPedido(items);

  const totalBase = items.reduce((s, i) => s + (i.precio * (i.cantidad || 1)), 0);
  const { cupon, descuentoMonto } = await resolverCuponPedido(telefono, opts.cupon, totalBase);
  const totalFinal = Math.round((totalBase - descuentoMonto) * 100) / 100;

  const pedido = {
    id: `PED-${Date.now()}`,
    fecha: new Date().toISOString(),
    // Si el cupon cubre el 100% (totalFinal <= 0), Netpay no puede cobrar $0
    // -- el pedido se marca "pendiente" (pagado) directo, igual que un
    // pedido de sucursal que se paga en persona, en vez de esperar un pago
    // que nunca se va a pedir.
    estado: totalFinal <= 0 ? "pendiente" : "pendiente_pago",
    telefono_cliente: telefono,
    nombre_cliente: opts.nombreCliente || null,
    sucursal: opts.sucursal,
    items,
    tipo: "domicilio",
    direccion: opts.direccion || null,
    colonia: opts.colonia || null,
    municipio: opts.municipio || null,
    estado_direccion: opts.estadoDireccion || null,
    codigo_postal: opts.codigoPostal || null,
    referencias: opts.referencias || null,
    ubicacion_gps: opts.coords ? {
      latitude: opts.coords.lat,
      longitude: opts.coords.lng,
      maps_url: opts.mapsUrl || `https://maps.google.com/?q=${opts.coords.lat},${opts.coords.lng}`
    } : null,
    cupon_codigo: cupon?.codigo || null,
    descuento_porcentaje: cupon?.porcentaje || null,
    descuento_monto: descuentoMonto || null,
  };
  await db.guardarPedido(pedido);
  await db.eliminarEstadoPedido(telefono);
  await db.guardarHistorial(telefono, []);
  logger.info(`Pedido pre-registrado (${pedido.estado}): ${pedido.id} -> ${pedido.sucursal}`);
  if (cupon) await db.incrementarUsoCupon(cupon.codigo).catch(e => logger.error("Error incrementando uso de cupon: " + e.message));
  // NUEVO (17-nov-2026): si el cupón cubrió el 100% (estado ya es
  // "pendiente", no "pendiente_pago"), no hay pago con tarjeta que esperar
  // -- se manda a Telnet de una vez. El caso normal (con pago via Netpay) se
  // manda desde webhook_netpay.js hasta que el pago se confirme.
  if (pedido.estado === "pendiente") {
    enviarPedidoATelnet(pedido, { pagadaConTarjeta: false }).catch(e => logger.error(`Error inesperado mandando el pedido ${pedido.id} a Telnet: ${e.message}`));
  }

  // Recordar esta direccion para el proximo pedido del mismo telefono (ver
  // tabla "clientes"). No bloquea el flujo si falla -- es una mejora de
  // conveniencia, no algo critico para completar el pedido actual.
  if (pedido.direccion) {
    db.guardarClienteDireccion(telefono, {
      nombre: pedido.nombre_cliente,
      direccion: pedido.direccion,
      colonia: pedido.colonia,
      municipio: pedido.municipio,
      estado_direccion: pedido.estado_direccion,
      codigo_postal: pedido.codigo_postal,
      lat: pedido.ubicacion_gps?.latitude || null,
      lng: pedido.ubicacion_gps?.longitude || null,
      maps_url: pedido.ubicacion_gps?.maps_url || null,
    }).catch(e => logger.error("Error guardando direccion del cliente: " + e.message));
  }

  const itemsTexto = items.map(formatearItemTexto).join("\n");
  const totalTexto = lineasTotal(totalBase, cupon, descuentoMonto);

  // Cupon de 100%: no hay nada que cobrar, se confirma directo sin link de pago.
  if (totalFinal <= 0) {
    await enviarMensaje(telefono,
      `🍣 ¡Tu pedido está confirmado!\n\nID: ${pedido.id}\n\n${itemsTexto}\n\n${totalTexto}\nSucursal: ${pedido.sucursal}\nDirección: ${pedido.direccion}\n\n🎉 ¡Tu cupón cubre el 100%, no necesitas pagar nada!`
    );
    return;
  }

  const facturacionRespaldo = await datosFacturacionConRespaldo(pedido);
  const resultadoPago = await generarLinkPago({
    items,
    referencia: pedido.id,
    telefono,
    nombreCliente: pedido.nombre_cliente,
    direccion: pedido.direccion,
    colonia: pedido.colonia,
    municipio: facturacionRespaldo.municipio,
    estadoDireccion: facturacionRespaldo.estadoDireccion,
    codigoPostal: facturacionRespaldo.codigoPostal,
    descuentoMonto,
    cuponCodigo: cupon?.codigo,
  });

  if (resultadoPago.exito) {
    await db.guardarSessionNetpay(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId);
    // programarRevisionRespaldo(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId); // desactivado 07-oct-2026, ver nota junto al require arriba
    await enviarMensaje(telefono,
      `🍣 ¡Tu pedido está listo para confirmar!\n\nID: ${pedido.id}\n\n${itemsTexto}\n\n${totalTexto}\nSucursal: ${pedido.sucursal}\nDirección: ${pedido.direccion}\n\n💳 Para confirmar tu pedido realiza tu pago aquí:\n${resultadoPago.linkPago}\n\n⏱️ Tienes 15 minutos para completar el pago.`
    );
    // Recordatorio a los 10 minutos si sigue sin pagar
    setTimeout(async () => {
      const pedidoActual = (await db.obtenerPedidos(null, "gerente")).find(p => p.id === pedido.id);
      if (pedidoActual && pedidoActual.estado === "pendiente_pago") {
        await enviarMensaje(telefono,
          `⏱️ Recordatorio: tu pedido ${pedido.id} sigue esperando confirmación de pago. Tienes 5 minutos más antes de que se cancele.\n\n${resultadoPago.linkPago}`
        );
      }
    }, 10 * 60 * 1000);
    // Cancelar automaticamente a los 15 minutos si no ha pagado
    setTimeout(async () => {
      const pedidoActual = (await db.obtenerPedidos(null, "gerente")).find(p => p.id === pedido.id);
      if (pedidoActual && pedidoActual.estado === "pendiente_pago") {
        await db.actualizarEstadoPedido(pedido.id, "cancelado");
        await enviarMensaje(telefono,
          `Tu pedido ${pedido.id} fue cancelado por falta de pago. Si quieres intentar de nuevo, ¡escríbenos! 🍣`
        );
        logger.info(`Pedido ${pedido.id} cancelado automaticamente por falta de pago`);
        // NUEVO (06-oct-2026, pedido por Diego): antes esta cancelacion solo
        // se le avisaba al cliente -- Diego se entero de un caso real (el
        // cliente SI habia pagado, pero el webhook de Netpay nunca llego)
        // hasta que el cliente se quejo directamente con el. Ahora se le
        // avisa a Diego tambien, en el momento, para que pueda revisar en
        // Netpay si el cliente de verdad pago antes de que se pierda el
        // pedido sin que nadie se de cuenta.
        // AMPLIADO (03-dic-2026, pedido por Diego: le preocupan las alertas
        // falsas): un numero que repite esto varias veces el mismo dia ya no
        // es un posible fallo aislado de Netpay (eso se ve una vez, no
        // seguido) -- mas probable es alguien jugando con el bot. Se avisa
        // como antes la 1a vez (por si de verdad fue un fallo de Netpay), una
        // nota informativa a la 3a, y despues de eso solo queda en el log --
        // sin seguir saturando el WhatsApp de Diego por el mismo numero.
        const canceladosHoy = await db.contarPedidosCanceladosRecientes(telefono, 24);
        if (canceladosHoy <= 1) {
          notificarDuenoPedido(pedido, `🟠 Un pedido se canceló automáticamente por falta de pago.\n\nPedido: ${pedido.id}\nCliente: ${telefono.replace("whatsapp:", "")}\nSucursal: ${pedido.sucursal}\nLink de pago: ${resultadoPago.linkPago}\n\nSi el cliente dice que sí pagó, revisa manualmente en el panel de Netpay -- puede ser que el aviso de pago no nos haya llegado.`);
        } else if (canceladosHoy === 3) {
          notificarDuenoPedido(pedido, `ℹ️ El número ${telefono.replace("whatsapp:", "")} ya lleva ${canceladosHoy} pedidos cancelados por falta de pago hoy. Probablemente no es un cliente real (o está probando el sistema) -- no te vamos a seguir avisando por cada uno hoy.`);
        } else {
          logger.info(`Pedido ${pedido.id}: aviso a Diego omitido (${telefono} ya lleva ${canceladosHoy} cancelaciones hoy)`);
        }
      }
    }, 15 * 60 * 1000);
  } else {
    // Si falla la generacion del link, avisar y dejar pedido pendiente para revision manual
    await enviarMensaje(telefono,
      `😕 Tu pedido fue registrado (ID: ${pedido.id}) pero tuvimos un problema generando el link de pago. Te contactaremos en breve para confirmar el pago, o si prefieres no esperar, puedes ordenar directo en nuestra página oficial: https://pedir.mrsushi.mx/`
    );
    logger.error(`Fallo generacion de link de pago para ${pedido.id}: ${resultadoPago.error}`);
    notificarDuenoPedido(pedido, `🔴 Netpay falló al generar el link de pago.\n\nPedido: ${pedido.id}\nCliente: ${telefono.replace("whatsapp:", "")}\nMotivo: ${resultadoPago.error}\n\nEl cliente ya recibió aviso, pero necesita que le confirmes el pago manualmente.`);
  }
}

// ── Extrae items del historial con precios REALES del menu ────────────────────
// CORREGIDO: antes se usaba un solo regex sobre TODO el texto del mensaje
// junto, buscando "NombreDelPlatillo $precio". Ese regex solo permitia
// letras/espacios/puntos entre el nombre y el "$" -- cualquier otro caracter
// (":", numeros, parentesis) lo cortaba. El problema real: cuando el agente
// resume el pedido en una lista tipo "Sushi Mr. Manchego: $195" (formato muy
// comun, "Nombre: $precio"), los dos puntos rompian el match justo antes del
// nombre, dejando un nombre vacio -- ese producto se perdia por completo del
// pedido (bug reportado: pedido de 2 productos, solo se registraba 1).
// Ahora se procesa linea por linea: se toma todo lo que hay ANTES del "$" en
// esa linea, se limpian los simbolos de lista al inicio (bullets, numeros,
// puntos de numeracion) y los dos puntos/espacios al final -- mucho mas
// tolerante a como el agente decida formatear el resumen del pedido.
function extraerItemsConPreciosReales(historial) {
  const items = [];
  for (let i = historial.length - 1; i >= 0; i--) {
    if (historial[i].role === "assistant") {
      const texto = historial[i].content;
      for (const linea of texto.split("\n")) {
        const m = linea.match(/\$\s*(\d+)/);
        if (!m) continue;
        const nombre = linea.slice(0, m.index)
          .replace(/^[\s•\-\*\d\.\)]+/, "") // bullets/numeros de lista al inicio
          .replace(/[:\s]+$/, "") // dos puntos y espacios sueltos al final
          .trim();
        if (nombre.length > 3) {
          const platillo = buscarPlatillo(nombre);
          if (platillo && !items.find(x => x.nombre === platillo.nombre)) {
            items.push({ nombre: platillo.nombre, precio: platillo.precio, cantidad: 1 });
          }
        }
      }
      if (items.length > 0) break;
    }
  }
  return items;
}

router.post("/webhook", validarFirmaTwilio, async (req, res) => {
  res.set("Content-Type", "text/xml").send("<Response></Response>");
  try {
    const telefono = req.body.From;
    if (!telefono) return;

    // ── Ignorar mensajes que no son de WhatsApp (ej: SMS de verificacion de Meta) ──
    // El mismo webhook recibe tanto WhatsApp como SMS del numero nuevo. Sin este
    // filtro, un SMS (From sin prefijo "whatsapp:") se procesaba como si fuera un
    // cliente, y al intentar responder por WhatsApp fallaba con error 21910
    // (mezcla de canales: SMS entrante / WhatsApp saliente).
    if (!telefono.startsWith("whatsapp:")) {
      logger.info(`Mensaje ignorado (no es WhatsApp, probablemente SMS): ${telefono}`);
      return;
    }

    // NUEVO (03-dic-2026, pedido por Diego): si este numero ya se paso del
    // limite de mensajes, se ignora (ni se le manda nada a la IA ni se
    // procesa como pedido/GPS/etc.) para no seguir generando costo mientras
    // siga mandando mensajes muy seguido. Se le avisa UNA sola vez por racha,
    // no en cada mensaje bloqueado.
    if (excedioLimiteDeMensajes(telefono)) {
      if (!avisoLimiteEnviado.has(telefono)) {
        avisoLimiteEnviado.add(telefono);
        logger.warn(`${telefono} supero el limite de ${MAX_MENSAJES_EN_VENTANA} mensajes en ${VENTANA_LIMITE_MENSAJES_MS / 60000} min -- se ignoran sus siguientes mensajes por un rato.`);
        await enviarMensaje(telefono, "Estamos recibiendo muchos mensajes tuyos muy seguido 🙏 Danos unos minutos y vuelve a escribir.");
      }
      return;
    }

    // ── GPS ───────────────────────────────────────────────────────────────
    if (req.body.Latitude && req.body.Longitude) {
      const lat = parseFloat(req.body.Latitude);
      const lng = parseFloat(req.body.Longitude);
      const maps_url = `https://maps.google.com/?q=${lat},${lng}`;

      // Si el bot esta esperando que el cliente escriba su direccion (ej.
      // porque Google no pudo reconocer lo que escribio antes, o porque el
      // cliente prefiere compartir su ubicacion directamente), tratar la
      // ubicacion recibida como la direccion: geocodificacion inversa +
      // mismo flujo de resolver sucursal que usa el texto.
      const estadoActual = await db.obtenerEstadoPedido(telefono);
      if (estadoActual?.fase === "esperando_direccion") {
        logger.info(`Ubicacion GPS recibida en fase esperando_direccion (${lat}, ${lng}) -- usando geocodificacion inversa`);
        const geoResult = await geocodificarInverso(lat, lng);
        await resolverDireccionYPreguntarSucursal(telefono, estadoActual, geoResult);
        return;
      }

      // Comportamiento por defecto: el cliente comparte su ubicacion sin que
      // se le haya pedido (ej. para afinar la entrega de un pedido que ya
      // hizo) -- se actualiza el pedido a domicilio mas reciente.
      await db.actualizarGPSPedido(telefono, { latitude: lat, longitude: lng, maps_url });
      await enviarMensaje(telefono, "📍 ¡Ubicación recibida! Ya la guardamos para la entrega.");
      return;
    }

    // ── MEDIA (audios, fotos, documentos) ────────────────────────────────
    // CORREGIDO (31-ago-2026, reportado por Diego en una prueba real): cuando
    // el cliente manda una nota de voz (u otro archivo), WhatsApp/Twilio manda
    // el campo "Body" vacio. Sin este bloque, el `if (!mensaje...) return;`
    // de abajo ignoraba el mensaje por completo -- el bot no contestaba nada,
    // lo cual se sentia como que se habia "congelado". Por ahora no
    // transcribimos audios (decision explicita de Diego, mas rapido que
    // integrar Whisper), pero como minimo se le avisa al cliente que no
    // pudimos escucharlo/verlo, para que no se quede esperando en silencio.
    const numMedia = parseInt(req.body.NumMedia || "0", 10);
    if (numMedia > 0 && (!req.body.Body || req.body.Body.trim().length === 0)) {
      const tipoMedia = req.body.MediaContentType0 || "";
      const esAudio = tipoMedia.startsWith("audio/");
      logger.info(`Media sin texto recibida de ${telefono} (tipo: ${tipoMedia || "desconocido"}) -- se pidio texto en su lugar`);
      await enviarMensaje(telefono,
        esAudio
          ? "🙏 Por ahora no puedo escuchar notas de voz. ¿Me lo escribes por favor?"
          : "🙏 Por ahora no puedo ver ese tipo de archivo. ¿Me lo escribes por favor?"
      );
      return;
    }

    const mensaje = req.body.Body;
    if (!mensaje || mensaje.trim().length === 0) return;
    // Ignorar mensajes que son solo puntuacion o simbolos sin contenido real
    if (/^[?!.,;:\-_*#@$%^&()]+$/.test(mensaje.trim())) {
      logger.info(`Mensaje ignorado (solo simbolos): "${mensaje}"`);
      return;
    }
    logger.info(`Msg de ${telefono}: ${mensaje.substring(0, 80)}`);

    // ── CASO 0: Cliente quiere reintentar un pago rechazado ────────────────
    if (esReintentarPago(mensaje)) {
      const pedidoPendiente = await db.obtenerPedidoPendientePagoPorTelefono(telefono);

      if (!pedidoPendiente) {
        await enviarMensaje(telefono,
          `No encontramos ningun pedido tuyo esperando pago en este momento. Si quieres hacer un pedido nuevo, dime que te gustaria pedir.`
        );
        return;
      }

      // No se reinicia el temporizador de cancelacion automatica (sigue
      // corriendo desde la creacion original del pedido) -- el cliente
      // conserva el mismo limite total de 15 minutos que ya se le informo.
      await reenviarLinkPago(pedidoPendiente);
      return;
    }

    // ── CASO 0.5: Cliente pide factura ─────────────────────────────────────
    // Se manda tal cual desde el codigo (ver esPeticionFactura arriba) en vez
    // de dejar que la IA la redacte, para que la liga nunca salga envuelta en
    // formato Markdown que WhatsApp no renderiza.
    if (esPeticionFactura(mensaje)) {
      await enviarMensaje(telefono, MENSAJE_FACTURACION);
      return;
    }

    // ── CASO 1: Cliente confirma sucursal sugerida ────────────────────────
    let estado = await db.obtenerEstadoPedido(telefono);

    // Si el estado quedo abandonado (el cliente nunca respondio, o se fue a otra
    // cosa y regreso horas despues), ignorarlo -- si no, un saludo nuevo como
    // "hola quiero hacer un pedido" se intentaria validar como si fuera una
    // direccion, porque el sistema seguiria pensando que la esta esperando.
    const ESTADO_EXPIRA_MS = 30 * 60 * 1000; // 30 minutos
    if (estado?._ts && (Date.now() - estado._ts > ESTADO_EXPIRA_MS)) {
      logger.info(`Estado abandonado (fase=${estado.fase}) ignorado por antiguedad para ${telefono}`);
      await db.eliminarEstadoPedido(telefono);
      estado = null;
    }

    // Si el cliente claramente quiere empezar de nuevo, no tratar su mensaje
    // como si fuera la direccion/confirmacion que se estaba esperando.
    const quiereReiniciar = /\b(hola|buenas|buenos dias|buenas tardes|buenas noches|otro pedido|nuevo pedido|cancelar)\b/i.test(mensaje.trim());
    if (estado && quiereReiniciar && mensaje.trim().split(/\s+/).length <= 8) {
      logger.info(`Cliente reinicio conversacion (estaba en fase=${estado.fase}) para ${telefono}`);
      await db.eliminarEstadoPedido(telefono);
      estado = null;
    }

    // Quita acentos para comparar -- muchos clientes escriben "satelite" o
    // "galerias" sin tilde, y antes eso no hacia match con "Satélite"/"Galerías"
    // tal como estan guardados en config/restaurante.js.
    function normalizarTexto(s) {
      return s.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    }

    // Detecta si el mensaje nombra una sucursal especifica, sin importar si
    // tambien usa una palabra de confirmacion tipica (si/dale/ok). No exige el
    // nombre completo exacto -- clientes reales escriben solo una palabra del
    // nombre (ej. "de Hahha" en vez de "de Hahha Azul").
    //
    // Devuelve: la sucursal si hay una sola coincidencia clara, null si no hay
    // ninguna, o {ambiguo:true, opciones:[...]} si el mensaje podria referirse
    // a mas de una sucursal (ej. "Hahha" coincide con Hahha Azul Y Hahha
    // Esmeralda; "Galerias" coincide con 3 sucursales distintas) -- en ese caso
    // NO hay que adivinar cual quiso decir, hay que preguntarle.
    function sucursalNombradaEnMensaje(texto) {
      const restaurante = require("../../config/restaurante");
      const t = normalizarTexto(texto);

      const coincidenciaExacta = restaurante.sucursales.find(s => t.includes(normalizarTexto(s.nombre)));
      if (coincidenciaExacta) return coincidenciaExacta;

      const candidatas = restaurante.sucursales.filter(s => {
        const palabrasClave = normalizarTexto(s.nombre).split(/\s+/).filter(p => p.length >= 4);
        return palabrasClave.some(p => t.includes(p));
      });

      if (candidatas.length === 1) return candidatas[0];
      if (candidatas.length > 1) return { ambiguo: true, opciones: candidatas };
      return null;
    }

    const sucursalDetectadaEnMensaje = sucursalNombradaEnMensaje(mensaje);

    // Mensaje ambiguo (coincide con varias sucursales por palabra clave) --
    // preguntar cual quiso decir, en vez de elegir una al azar.
    if (estado?.fase === "esperando_confirmacion_sucursal" && sucursalDetectadaEnMensaje?.ambiguo) {
      await enviarMensaje(telefono,
        `¿Cuál de estas sucursales prefieres? ${sucursalDetectadaEnMensaje.opciones.map(s => s.nombre).join(", ")}`
      );
      return;
    }

    if (estado?.fase === "esperando_confirmacion_sucursal" && (esConfirmacion(mensaje) || sucursalDetectadaEnMensaje)) {
      // Verificar si el cliente eligio una sucursal diferente a la sugerida
      const sucursalElegida = sucursalDetectadaEnMensaje;
      if (sucursalElegida) {
        // Si la sucursal que nombro esta desactivada temporalmente (ej. tiene
        // un menu distinto ahora mismo), avisarle en vez de proceder como si
        // estuviera disponible.
        const sucursalesActivasAqui = await obtenerSucursalesActivas();
        const estaActiva = sucursalesActivasAqui.some(s => s.nombre === sucursalElegida.nombre);
        if (!estaActiva) {
          await enviarMensaje(telefono,
            `Por el momento no estamos recibiendo pedidos en ${sucursalElegida.nombre}. ¿Prefieres alguna de estas? ${listaNombres(sucursalesActivasAqui)}`
          );
          return;
        }
        // Si el cliente nombro una sucursal especifica, validar que SI quede
        // dentro del radio de entrega -- antes se aceptaba sin verificar,
        // lo cual permitia pedir una sucursal fuera de rango sin restriccion.
        if (estado.coords) {
          const sucursalesDB = await db.obtenerSucursales();
          const sucursalDB = sucursalesDB.find(s => s.nombre === sucursalElegida.nombre);
          if (sucursalDB?.lat && sucursalDB?.lng) {
            const distancia = calcularDistanciaKm(estado.coords.lat, estado.coords.lng, Number(sucursalDB.lat), Number(sucursalDB.lng));
            if (distancia > RADIO_ENTREGA_KM) {
              await enviarMensaje(telefono,
                `La sucursal ${sucursalElegida.nombre} queda a ${distancia.toFixed(1)} km de tu domicilio, fuera de nuestro rango de entrega (${RADIO_ENTREGA_KM} km). ¿Prefieres que te enviemos desde *${estado.sucursal_sugerida}*, o prefieres recoger tu pedido en ${sucursalElegida.nombre}?`
              );
              return;
            }
          }
        }
        estado.sucursal_sugerida = sucursalElegida.nombre;
        logger.info(`Cliente eligio sucursal diferente: ${sucursalElegida.nombre}`);
      }
      logger.info(`Confirmacion: ${telefono} -> ${estado.sucursal_sugerida}`);

      await crearPedidoDomicilioYPedirPago(telefono, {
        sucursal: estado.sucursal_sugerida,
        items: estado.items,
        nombreCliente: estado.nombre_cliente,
        direccion: estado.direccion,
        colonia: estado.colonia,
        municipio: estado.municipio,
        estadoDireccion: estado.estado_direccion,
        codigoPostal: estado.codigo_postal,
        referencias: estado.referencias,
        coords: estado.coords,
        mapsUrl: estado.maps_url,
        cupon: estado.cupon,
      });
      return;
    }

    // ── CASO 2: Cliente da su direccion (viene del flujo normal) ──────────
    // NOTA: ya no exige tieneDireccion(mensaje) aqui. Si el bot ya pidio la direccion
    // en el turno anterior (fase=esperando_direccion), CUALQUIER respuesta del cliente
    // es su intento de direccion -- depender de palabras clave (calle/avenida/CP, etc.)
    // causaba que reintentos sin esas palabras (ej. sin repetir el CP) se perdieran
    // en silencio, sin validar ni responder nada mas.
    if (estado?.fase === "esperando_direccion") {
      // Si le ofrecimos su direccion guardada de un pedido anterior y el
      // cliente solo confirma ("si", "va", "dale"...), usarla directo sin
      // llamar a Google Maps otra vez -- ya tenemos todos los datos guardados.
      if (estado.direccion_guardada && esConfirmacion(mensaje)) {
        logger.info(`Cliente confirmo su direccion guardada de siempre`);
        await resolverDireccionYPreguntarSucursal(telefono, estado, {
          direccion: estado.direccion_guardada.direccion,
          colonia: estado.direccion_guardada.colonia,
          municipio: estado.direccion_guardada.municipio,
          estado: estado.direccion_guardada.estado_direccion,
          codigoPostal: estado.direccion_guardada.codigo_postal,
          coords: estado.direccion_guardada.coords,
          maps_url: estado.direccion_guardada.maps_url,
        });
        return;
      }

      logger.info(`Direccion recibida, validando con Google Maps...`);

      // Validar direccion con Google Maps
      const geoResult = await validarDireccion(mensaje);

      if (!geoResult.valida) {
        await enviarMensaje(telefono,
          `No encontramos esa dirección. Puedes intentar de nuevo con calle, número, colonia y municipio, o compartir tu ubicación en tiempo real 📍 (icono del clip 📎 de WhatsApp → "Ubicación").`
        );
        return;
      }

      await resolverDireccionYPreguntarSucursal(telefono, estado, geoResult, detectarSucursalPorZona(mensaje));
      return;
    }

    // ── CASO 3: Domicilio + direccion en mismo mensaje ────────────────────
    if (pideDomicilio(mensaje) && tieneDireccion(mensaje)) {
      const historial = await db.obtenerHistorial(telefono);
      const resultado = await procesarMensaje(historial, mensaje, await obtenerSucursalesActivas());
      await db.guardarHistorial(telefono, resultado.historialActualizado);

      // Validar direccion con Google Maps
      const geoResult = await validarDireccion(mensaje);

      if (!geoResult.valida) {
        // Guardar lo ya detectado (items, nombre) en fase "esperando_direccion"
        // para que, si el cliente comparte su ubicacion GPS a continuacion en
        // vez de reescribir la direccion, el bot pueda completar el pedido con
        // geocodificacion inversa en vez de perder todo el contexto.
        const itemsParaFallback = resultado.datos?.pedido?.items
          ? normalizarItemsPedido(resultado.datos.pedido.items)
          : extraerItemsConPreciosReales(resultado.historialActualizado);
        await db.guardarEstadoPedido(telefono, {
          fase: "esperando_direccion",
          items: itemsParaFallback,
          nombre_cliente: resultado.nombreCliente || estado?.nombre_cliente || null,
          cupon: resultado.datos?.pedido?.cupon || resultado.cuponCodigo || estado?.cupon || null,
        });
        await enviarMensaje(telefono,
          `No pudimos confirmar esa dirección. Puedes intentar de nuevo con calle, número, colonia y municipio, o compartir tu ubicación en tiempo real 📍 (icono del clip 📎 de WhatsApp → "Ubicación").`
        );
        return;
      }

      const dirFinal = geoResult.direccion;
      const zona = detectarSucursalPorZona(dirFinal) || detectarSucursalPorZona(mensaje);

      if (zona) {
        const items = resultado.datos?.pedido?.items
          ? normalizarItemsPedido(resultado.datos.pedido.items)
          : extraerItemsConPreciosReales(resultado.historialActualizado);

        // Filtro de radio de entrega, igual que en el CASO 2.
        const resolucion = await resolverSucursalPorDistancia(zona, geoResult.coords);

        if (!resolucion.dentroDeRadio) {
          await db.eliminarEstadoPedido(telefono);
          await enviarMensaje(telefono,
            `Tu direccion (${dirFinal}) queda fuera de nuestra zona de entrega a domicilio (radio de ${RADIO_ENTREGA_KM} km de cualquiera de nuestras sucursales). ¿Prefieres recoger tu pedido en alguna sucursal? Tenemos: ${listaNombres(await obtenerSucursalesActivas())}`
          );
          return;
        }

        // Dentro de este bloque (zona detectada) resolucion.sucursal siempre
        // viene con valor, ya que el caso "sin ninguna sucursal disponible" ya
        // se filtro arriba con el chequeo de dentroDeRadio. Se pregunta igual
        // que en CASO 2 -- informa la mas cercana y pregunta, sin explicar
        // "queda un poco lejos".
        const sucursalFinal = resolucion.sucursal;
        logger.info(`Direccion + domicilio en mismo mensaje: "${dirFinal}" -> Sucursal sugerida: ${sucursalFinal}${resolucion.cambio ? ` (zona detectada "${zona}" quedaba fuera de rango)` : ""}, items: ${items.length}`);

        await db.guardarEstadoPedido(telefono, {
          fase: "esperando_confirmacion_sucursal",
          sucursal_sugerida: sucursalFinal,
          nombre_cliente: resultado.nombreCliente || estado?.nombre_cliente || null,
          cupon: resultado.datos?.pedido?.cupon || resultado.cuponCodigo || estado?.cupon || null,
          items,
          direccion: dirFinal,
          colonia: geoResult.colonia || null,
          municipio: geoResult.municipio || null,
          estado_direccion: geoResult.estado || null,
          codigo_postal: geoResult.codigoPostal || null,
          coords: geoResult.coords || null,
          maps_url: geoResult.maps_url || null,
        });
        await enviarMensaje(telefono,
          `📍 Dirección confirmada: ${dirFinal}\n\nTu sucursal más cercana es *${sucursalFinal}* 🍣. ¿Te enviamos desde ahí o prefieres otra?`
        );
        return;
      }
    }

    // ── CASO 4: Detectar si pide menu -> mandar PDF directo sin pasar por GPT ─
    const msgNorm = mensaje.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    const pideMenu = /\b(menu|carta|platillos|que tienen|que ofrecen|ver menu|mostrar menu)\b/.test(msgNorm);
    if (pideMenu) {
      logger.info(`Cliente pidio menu -> enviando PDF directo`);
      await enviarMensaje(telefono, "🍣 ¡Claro! Aquí tienes nuestro menú completo:");
      await enviarMenuPDF(telefono);
      return;
    }

    // ── CASO 5: Flujo normal con Groq ─────────────────────────────────────
    const sucursalesActivasCaso5 = await obtenerSucursalesActivas();
    const historial = await db.obtenerHistorial(telefono);
    const resultado = await procesarMensaje(historial, mensaje, sucursalesActivasCaso5);
    await db.guardarHistorial(telefono, resultado.historialActualizado);

    // CORREGIDO: antes, cuando el cliente daba su nombre a mitad de
    // conversacion, no se guardaba en ningun lado -- el pedido final se
    // creaba con nombre_cliente=null sin importar lo que el cliente hubiera
    // dicho, porque nada en este archivo capturaba esa respuesta. Ahora se
    // guarda en cuanto el agente lo detecta (etiqueta [NOMBRE] de agente.js),
    // sin importar en que paso del flujo este, y se conserva junto con el
    // resto del estado para que llegue hasta el pedido final.
    if (resultado.nombreCliente && resultado.nombreCliente !== estado?.nombre_cliente) {
      estado = { ...(estado || {}), nombre_cliente: resultado.nombreCliente };
      await db.guardarEstadoPedido(telefono, estado);
      logger.info(`Nombre del cliente guardado para ${telefono}: ${resultado.nombreCliente}`);
    }

    // Igual que con el nombre: el cupon se guarda en cuanto el agente lo
    // detecta (etiqueta [CUPON] de agente.js), sin importar en que paso del
    // flujo este, para que llegue hasta el pedido final aunque el cliente lo
    // haya mencionado varios turnos antes de confirmar.
    if (resultado.cuponCodigo && resultado.cuponCodigo !== estado?.cupon) {
      estado = { ...(estado || {}), cupon: resultado.cuponCodigo };
      await db.guardarEstadoPedido(telefono, estado);
      logger.info(`Cupón guardado para ${telefono}: ${resultado.cuponCodigo}`);
    }

    // NUEVO (23-sep-2026, pedido por Diego): quejas de clientes. El agente ya
    // intento resolverla con la informacion que tenia (ver QUEJA O PROBLEMA
    // DEL CLIENTE en agente.js), sin ofrecer compensacion por su cuenta --
    // aqui solo se registra para que quede en el dashboard (pestaña Quejas).
    // Se guarda un marcador en "estado" (igual que nombre_cliente/cupon) para
    // no duplicar el registro si el modelo repite la misma etiqueta en el
    // siguiente turno.
    if (resultado.queja && resultado.queja.descripcion !== estado?.ultima_queja) {
      estado = { ...(estado || {}), ultima_queja: resultado.queja.descripcion };
      await db.guardarEstadoPedido(telefono, estado);

      const pedidoReciente = await db.obtenerPedidoMasRecientePorTelefono(telefono).catch(() => null);
      const nuevaQueja = {
        id: `QJ-${Date.now()}`,
        fecha: new Date().toISOString(),
        telefono_cliente: telefono,
        nombre_cliente: resultado.nombreCliente || estado?.nombre_cliente || null,
        sucursal: pedidoReciente?.sucursal || null,
        pedido_id: pedidoReciente?.id || null,
        categoria: resultado.queja.categoria || "otro",
        descripcion: resultado.queja.descripcion || null,
        estado: resultado.queja.resuelta ? "resuelta" : "nueva",
        resuelta_por: resultado.queja.resuelta ? "agente" : null,
      };
      await db.guardarQueja(nuevaQueja);
      logger.info(`Queja registrada (${nuevaQueja.id}, ${nuevaQueja.estado}): ${nuevaQueja.categoria} -- ${nuevaQueja.descripcion}`);

      if (!resultado.queja.resuelta) {
        notificarDueno(`🟠 Un cliente tiene una queja que el agente no pudo resolver solo.\n\nCategoría: ${nuevaQueja.categoria}\nCliente: ${telefono.replace("whatsapp:", "")}${nuevaQueja.nombre_cliente ? ` (${nuevaQueja.nombre_cliente})` : ""}${nuevaQueja.sucursal ? `\nSucursal: ${nuevaQueja.sucursal}` : ""}\n\n"${nuevaQueja.descripcion}"\n\nYa quedó registrada en el dashboard (pestaña Quejas) -- dale seguimiento directo con el cliente.`);
      }
    }

    // Detectar si el agente esta pidiendo la direccion al cliente
    const textoBajo = resultado.texto.toLowerCase();
    const pidioDir = /direcci[oó]n|colonia|referencia/.test(textoBajo);
    const tieneProductos = resultado.datos?.pedido?.items?.length > 0 ||
      extraerItemsConPreciosReales(resultado.historialActualizado).length > 0;

    // NOTA: se compara contra estado?.fase (no solo estado) porque el bloque
    // de arriba puede haber creado un estado minimo (solo con nombre_cliente,
    // sin fase todavia) -- eso no debe impedir que este bloque arranque el
    // flujo de domicilio normalmente.
    let mensajeOverride = null;

    if (pidioDir && tieneProductos && !estado?.fase) {
      const items = resultado.datos?.pedido?.items ||
        extraerItemsConPreciosReales(resultado.historialActualizado);
      // Detectar si el agente ya menciono una sucursal en su respuesta (solo
      // entre las activas -- ya no deberia mencionar una inactiva porque el
      // prompt tampoco se la ofrece, pero se filtra aqui tambien por si acaso)
      const sucursalEnTexto = sucursalesActivasCaso5.find(s =>
        resultado.texto.toLowerCase().includes(s.nombre.toLowerCase())
      );

      // Si el telefono ya tiene una direccion guardada de un pedido anterior,
      // ofrecerla directamente en vez de pedirle al cliente que la escriba de
      // cero otra vez (solo cuando el agente todavia no menciono sucursal --
      // caso normal, recien se esta pidiendo la direccion).
      const clienteGuardado = !sucursalEnTexto ? await db.obtenerClientePorTelefono(telefono) : null;
      const direccionGuardada = clienteGuardado?.direccion ? {
        direccion: clienteGuardado.direccion,
        colonia: clienteGuardado.colonia,
        municipio: clienteGuardado.municipio,
        estado_direccion: clienteGuardado.estado_direccion,
        codigo_postal: clienteGuardado.codigo_postal,
        coords: (clienteGuardado.lat && clienteGuardado.lng) ? { lat: Number(clienteGuardado.lat), lng: Number(clienteGuardado.lng) } : null,
        maps_url: clienteGuardado.maps_url,
      } : null;

      await db.guardarEstadoPedido(telefono, {
        fase: sucursalEnTexto ? "esperando_confirmacion_sucursal" : "esperando_direccion",
        items: normalizarItemsPedido(items),
        sucursal_sugerida: sucursalEnTexto?.nombre || null,
        nombre_cliente: estado?.nombre_cliente || null,
        cupon: estado?.cupon || null,
        direccion: null,
        direccion_guardada: direccionGuardada,
      });
      logger.info(`Estado guardado: fase=${sucursalEnTexto ? "esperando_confirmacion_sucursal" : "esperando_direccion"}, sucursal=${sucursalEnTexto?.nombre || "null"}${direccionGuardada ? ", con direccion guardada sugerida" : ""}`);

      if (direccionGuardada) {
        mensajeOverride = `📍 ¿Enviamos a tu dirección de siempre (${direccionGuardada.direccion})? Responde "sí" para confirmarla, o mándame la nueva dirección / comparte tu ubicación en tiempo real si cambió.`;
      }
    }

    // Si el agente registro pedido directamente
    if (resultado.accion === "REGISTRAR_PEDIDO") {
      // CORREGIDO: antes se mandaban DOS mensajes seguidos cuando la IA
      // registraba el pedido directamente -- el texto de despedida de la IA
      // ("¡Perfecto! Tu pedido esta registrado... ¡Gracias!") Y, aparte, el
      // mensaje real de ejecutarAccion con el ID/detalle/link de pago. Ese
      // primer mensaje era pura redundancia (ejecutarAccion ya manda el
      // mensaje definitivo), asi que ya no se envia resultado.texto en este caso.
      // Si el cupon se capturo en un turno anterior (guardado en "estado") pero
      // el modelo no lo repitio dentro del JSON de [PEDIDO] en este turno, se
      // usa el guardado -- no depender de que la IA lo recuerde perfecto.
      if (resultado.datos?.pedido && !resultado.datos.pedido.cupon && estado?.cupon) {
        resultado.datos.pedido.cupon = estado.cupon;
      }
      await ejecutarAccion(resultado.accion, resultado.datos, telefono);
      await db.eliminarEstadoPedido(telefono);
    } else {
      if (resultado.accion === "REGISTRAR_RESERVACION" || resultado.accion === "ESCALAR_HUMANO") {
        await ejecutarAccion(resultado.accion, resultado.datos, telefono);
      }
      await enviarMensaje(telefono, mensajeOverride || resultado.texto);
    }

  } catch (error) {
    logger.error("Error webhook: " + error.message);
    // NUEVO (06-oct-2026, pedido por Diego): antes, si algo tronaba sin
    // avisar dentro del flujo del bot, el cliente simplemente se quedaba
    // sin ninguna respuesta -- no tenia forma de saber que algo fallo ni
    // que otra opcion tenia. Ahora se le manda un mensaje con un camino
    // alterno (la pagina oficial para pedir), y se le avisa a Diego para
    // que pueda revisar que fue lo que tronó.
    const telefonoDelError = req.body?.From;
    if (telefonoDelError && telefonoDelError.startsWith("whatsapp:")) {
      enviarMensaje(telefonoDelError,
        `😕 Lo sentimos, tuvimos un problema procesando tu mensaje. Puedes intentar de nuevo en un momento, o hacer tu pedido directo en nuestra página oficial: https://pedir.mrsushi.mx/`
      ).catch(e => logger.error("Error mandando mensaje de fallback por error de webhook: " + e.message));
      notificarDueno(`🔴 El bot tronó procesando un mensaje.\n\nCliente: ${telefonoDelError.replace("whatsapp:", "")}\nError: ${error.message}\n\nSe le avisó al cliente que puede pedir directo en https://pedir.mrsushi.mx/ mientras se revisa.`);
    }
  }
});

router.get("/webhook", (req, res) => res.send("Webhook activo"));

async function ejecutarAccion(accion, datos, telefono) {
  try {
    if (accion === "REGISTRAR_PEDIDO") {
      // Mismo bloqueo por horario que en crearPedidoDomicilioYPedirPago --
      // este es el otro camino por el que se puede registrar un pedido (la
      // IA lo detecta y genera la etiqueta [PEDIDO] directamente).
      if (!estaAbierto()) {
        await enviarMensaje(telefono, `🔴 En este momento estamos cerrados. Nuestro horario es: ${textoHorario()}. ¡Te esperamos entonces! 🍣`);
        await db.eliminarEstadoPedido(telefono);
        return;
      }

      const items = normalizarItemsPedido(datos.pedido?.items);

      // ── DOMICILIO: SIEMPRE debe pasar por pago, sin importar por cual de
      // los dos caminos (maquina de estados o esta etiqueta de la IA) llegue
      // la conversacion. Antes, este camino registraba el pedido como
      // "pendiente" directo, sin pago -- un cliente podia recibir su pedido
      // a domicilio gratis si la conversacion se salia del guion esperado.
      if (datos.pedido?.tipo === "domicilio") {
        const direccionCliente = datos.pedido?.direccion || "";
        const geoResult = await validarDireccion(direccionCliente);

        if (!geoResult.valida) {
          // Igual que en CASO 3: dejar el pedido "aparcado" en fase
          // esperando_direccion para que una ubicacion GPS compartida a
          // continuacion pueda completarlo via geocodificacion inversa.
          await db.guardarEstadoPedido(telefono, {
            fase: "esperando_direccion",
            items,
            nombre_cliente: datos.pedido?.nombre_cliente || null,
            cupon: datos.pedido?.cupon || null,
          });
          await enviarMensaje(telefono,
            `No pudimos confirmar tu dirección (${direccionCliente}). Puedes intentar de nuevo con calle, número, colonia y municipio, o compartir tu ubicación en tiempo real 📍 (icono del clip 📎 de WhatsApp → "Ubicación").`
          );
          return;
        }

        const zonaSugerida = datos.pedido?.sucursal || detectarSucursalPorZona(geoResult.direccion);
        const resolucion = await resolverSucursalPorDistancia(zonaSugerida, geoResult.coords);

        if (!resolucion.dentroDeRadio) {
          await enviarMensaje(telefono,
            `Tu direccion (${geoResult.direccion}) queda fuera de nuestra zona de entrega a domicilio (radio de ${RADIO_ENTREGA_KM} km de cualquiera de nuestras sucursales). ¿Prefieres recoger tu pedido en alguna sucursal?`
          );
          return;
        }

        const totalDomicilio = items.reduce((s, i) => s + (i.precio * (i.cantidad || 1)), 0);
        const { cupon, descuentoMonto } = await resolverCuponPedido(telefono, datos.pedido?.cupon, totalDomicilio);
        const totalFinalDomicilio = Math.round((totalDomicilio - descuentoMonto) * 100) / 100;

        const pedido = {
          id: `PED-${Date.now()}`,
          fecha: new Date().toISOString(),
          // Cupon de 100%: no hay nada que cobrar via Netpay, se marca pagado directo.
          estado: totalFinalDomicilio <= 0 ? "pendiente" : "pendiente_pago",
          telefono_cliente: telefono,
          nombre_cliente: datos.pedido?.nombre_cliente || null,
          sucursal: resolucion.sucursal,
          items,
          tipo: "domicilio",
          direccion: geoResult.direccion,
          colonia: geoResult.colonia || null,
          municipio: geoResult.municipio || null,
          estado_direccion: geoResult.estado || null,
          codigo_postal: geoResult.codigoPostal || null,
          referencias: datos.pedido?.referencias || null,
          ubicacion_gps: geoResult.coords ? {
            latitude: geoResult.coords.lat,
            longitude: geoResult.coords.lng,
            maps_url: geoResult.maps_url || null,
          } : null,
          cupon_codigo: cupon?.codigo || null,
          descuento_porcentaje: cupon?.porcentaje || null,
          descuento_monto: descuentoMonto || null,
        };
        await db.guardarPedido(pedido);
        logger.info(`Pedido pre-registrado (${pedido.estado}, via IA): ${pedido.id} -> ${pedido.sucursal}`);
        if (cupon) await db.incrementarUsoCupon(cupon.codigo).catch(e => logger.error("Error incrementando uso de cupon: " + e.message));
        // NUEVO (17-nov-2026): mismo caso que en crearPedidoDomicilioYPedirPago
        // -- cupón de 100%, nada que esperar de Netpay, se manda a Telnet ya.
        if (pedido.estado === "pendiente") {
          enviarPedidoATelnet(pedido, { pagadaConTarjeta: false }).catch(e => logger.error(`Error inesperado mandando el pedido ${pedido.id} a Telnet: ${e.message}`));
        }

        // Igual que en crearPedidoDomicilioYPedirPago: recordar esta direccion
        // para ofrecerla en el proximo pedido del mismo telefono.
        db.guardarClienteDireccion(telefono, {
          nombre: pedido.nombre_cliente,
          direccion: pedido.direccion,
          colonia: pedido.colonia,
          municipio: pedido.municipio,
          estado_direccion: pedido.estado_direccion,
          codigo_postal: pedido.codigo_postal,
          lat: pedido.ubicacion_gps?.latitude || null,
          lng: pedido.ubicacion_gps?.longitude || null,
          maps_url: pedido.ubicacion_gps?.maps_url || null,
        }).catch(e => logger.error("Error guardando direccion del cliente: " + e.message));

        const itemsTextoDomicilio = items.map(formatearItemTexto).join("\n");
        const totalTextoDomicilio = lineasTotal(totalDomicilio, cupon, descuentoMonto);

        if (totalFinalDomicilio <= 0) {
          await enviarMensaje(telefono,
            `🍣 ¡Tu pedido está confirmado!\n\nID: ${pedido.id}\n\n${itemsTextoDomicilio}\n\n${totalTextoDomicilio}\nSucursal: ${pedido.sucursal}\nDirección: ${pedido.direccion}\n\n🎉 ¡Tu cupón cubre el 100%, no necesitas pagar nada!`
          );
          return;
        }

        const facturacionRespaldoIA = await datosFacturacionConRespaldo(pedido);
        const resultadoPago = await generarLinkPago({
          items,
          referencia: pedido.id,
          telefono,
          nombreCliente: pedido.nombre_cliente,
          direccion: pedido.direccion,
          colonia: pedido.colonia,
          municipio: facturacionRespaldoIA.municipio,
          estadoDireccion: facturacionRespaldoIA.estadoDireccion,
          codigoPostal: facturacionRespaldoIA.codigoPostal,
          descuentoMonto,
          cuponCodigo: cupon?.codigo,
        });

        if (resultadoPago.exito) {
          await db.guardarSessionNetpay(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId);
          // programarRevisionRespaldo(pedido.id, resultadoPago.sessionId, resultadoPago.checkoutId); // desactivado 07-oct-2026, ver nota junto al require arriba
          await enviarMensaje(telefono,
            `🍣 ¡Tu pedido está listo para confirmar!\n\nID: ${pedido.id}\n\n${itemsTextoDomicilio}\n\n${totalTextoDomicilio}\nSucursal: ${pedido.sucursal}\nDirección: ${pedido.direccion}\n\n💳 Para confirmar tu pedido realiza tu pago aquí:\n${resultadoPago.linkPago}\n\n⏱️ Tienes 15 minutos para completar el pago.`
          );
        } else {
          await enviarMensaje(telefono,
            `😕 Tu pedido fue registrado (ID: ${pedido.id}) pero tuvimos un problema generando el link de pago. Te contactaremos en breve para confirmar el pago, o si prefieres no esperar, puedes ordenar directo en nuestra página oficial: https://pedir.mrsushi.mx/`
          );
          logger.error(`Fallo generacion de link de pago (via IA) para ${pedido.id}: ${resultadoPago.error}`);
          notificarDuenoPedido(pedido, `🔴 Netpay falló al generar el link de pago.\n\nPedido: ${pedido.id}\nCliente: ${telefono.replace("whatsapp:", "")}\nMotivo: ${resultadoPago.error}\n\nEl cliente ya recibió aviso, pero necesita que le confirmes el pago manualmente.`);
        }
        return;
      }

      // ── SUCURSAL (recoger): se paga en persona, no exige link de pago.
      const totalSucursal = items.reduce((s, i) => s + (i.precio * (i.cantidad || 1)), 0);
      const { cupon: cuponSucursal, descuentoMonto: descuentoSucursal } = await resolverCuponPedido(telefono, datos.pedido?.cupon, totalSucursal);

      const pedido = {
        id: `PED-${Date.now()}`,
        fecha: new Date().toISOString(),
        estado: "pendiente",
        telefono_cliente: telefono,
        nombre_cliente: datos.pedido?.nombre_cliente || null,
        sucursal: datos.pedido?.sucursal || "Por confirmar",
        items,
        tipo: "sucursal",
        direccion: null,
        colonia: null,
        referencias: null,
        ubicacion_gps: null,
        cupon_codigo: cuponSucursal?.codigo || null,
        descuento_porcentaje: cuponSucursal?.porcentaje || null,
        descuento_monto: descuentoSucursal || null,
      };
      await db.guardarPedido(pedido);
      logger.info(`Pedido en DB: ${pedido.id} -> ${pedido.sucursal}`);
      if (cuponSucursal) await db.incrementarUsoCupon(cuponSucursal.codigo).catch(e => logger.error("Error incrementando uso de cupon: " + e.message));
      // NUEVO (17-nov-2026, pedido por Diego): pedido de sucursal (para
      // recoger), se paga en persona -- se manda a Telnet de inmediato, no
      // hay ningun pago con tarjeta que esperar.
      enviarPedidoATelnet(pedido, { pagadaConTarjeta: false }).catch(e => logger.error(`Error inesperado mandando el pedido ${pedido.id} a Telnet: ${e.message}`));
      const itemsTexto = items.map(formatearItemTexto).join("\n");
      const totalTextoSucursal = lineasTotal(totalSucursal, cuponSucursal, descuentoSucursal);
      await enviarMensaje(telefono,
        `🍣 ¡Pedido registrado!\n\nID: ${pedido.id}\n\n${itemsTexto}\n\n${totalTextoSucursal}\nSucursal: ${pedido.sucursal}\n\n⏱️ Tiempo: ~40 min.`
      );
    } else if (accion === "REGISTRAR_RESERVACION") {
      const reservacion = {
        id: `RES-${Date.now()}`,
        fecha_registro: new Date().toISOString(),
        estado: "confirmada",
        telefono_cliente: telefono,
        ...datos.reservacion,
      };
      await db.guardarReservacion(reservacion);
      logger.info(`Reservacion en DB: ${reservacion.id}`);
    } else if (accion === "ESCALAR_HUMANO") {
      logger.warn(`ESCALACION para ${telefono}: ${datos.motivo}`);
    }
  } catch (error) {
    logger.error(`Error accion: ` + error.message);
  }
}

async function enviarMenuPDF(telefono) {
  try {
    const client = getTwilioClient();
    const menuUrl = `https://${process.env.APP_PUBLIC_DOMAIN || process.env.RAILWAY_PUBLIC_DOMAIN}/public/menu_mrsushi.pdf`;
    logger.info(`Enviando PDF a ${telefono}: ${menuUrl}`);
    await client.messages.create({
      from: `whatsapp:${process.env.TWILIO_PHONE_NUMBER}`,
      to: telefono,
      body: "Aqui esta nuestro menu completo:",
      mediaUrl: [menuUrl],
    });
    logger.info(`Menu PDF enviado a ${telefono}`);
  } catch(error) {
    logger.error(`Error enviando PDF: ` + error.message);
    // Fallback: mandar link al sitio web
    await enviarMensaje(telefono, "Puedes ver nuestro menu completo con fotos en: https://www.mrsushi.mx/pedir");
  }
}

async function enviarMensaje(telefono, texto) {
  try {
    const client = getTwilioClient();
    const LIMITE = 1500;

    if (texto.length <= LIMITE) {
      await client.messages.create({
        from: `whatsapp:${process.env.TWILIO_PHONE_NUMBER}`,
        to: telefono,
        body: texto,
      });
      logger.info(`Enviado a ${telefono}`);
      return;
    }

    // Dividir por saltos de linea respetando el limite
    const partes = [];
    const lineas = texto.split("\n");
    let parteActual = "";

    for (const linea of lineas) {
      if ((parteActual + "\n" + linea).length > LIMITE) {
        if (parteActual) partes.push(parteActual.trim());
        parteActual = linea;
      } else {
        parteActual = parteActual ? parteActual + "\n" + linea : linea;
      }
    }
    if (parteActual) partes.push(parteActual.trim());

    // Enviar cada parte con delay de 500ms
    for (let i = 0; i < partes.length; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, 500));
      await client.messages.create({
        from: `whatsapp:${process.env.TWILIO_PHONE_NUMBER}`,
        to: telefono,
        body: partes[i],
      });
      logger.info(`Enviado parte ${i+1}/${partes.length} a ${telefono}`);
    }
  } catch (error) {
    logger.error(`Error enviando: ` + error.message);
  }
}

module.exports = router;
// Se cuelga como propiedad del mismo router (que en Express es una funcion)
// para no romper `app.use(require("./whatsapp"))` en el servidor -- asi
// dashboard.js puede hacer `const { reenviarLinkPago } = require("../webhook/whatsapp")`
// y reusar la misma logica de Netpay/facturacion para el boton "Reenviar link".
module.exports.reenviarLinkPago = reenviarLinkPago;
// NUEVO (29-sep-2026, pedido por Diego): panel "Domicilio" del dashboard --
// pedidos que la sucursal toma a mano (telefono, mostrador) y para los que
// solo se genera el link de pago (la sucursal lo copia y se lo manda ella
// misma -- ver nota del 05-oct-2026 en la funcion sobre por que no se manda
// automatico por WhatsApp). Ver dashboard.js.
module.exports.crearPedidoManualYGenerarLink = crearPedidoManualYGenerarLink;
