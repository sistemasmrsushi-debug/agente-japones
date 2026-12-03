// probar_pedido_netpay_telnet.js
// =============================================
// Prueba de punta a punta (pedido por Diego: hacer la prueba "con la
// Netpay", no solo mandando el JSON directo a Telnet como hace
// probar_telnet.js): crea un pedido real en la base de datos para la
// "Sucursal de Prueba" (id 999 -- la misma que usa la prueba diaria
// automatizada, NUNCA visible para un cliente real en WhatsApp porque no
// esta en config/restaurante.js) y genera un link de pago REAL de Netpay
// para ese pedido.
//
// Por que esto SI prueba el flujo completo y probar_telnet.js no: ese script
// le hablaba directo al webservice de Telnet, sin pasar por Netpay ni por el
// webhook real. Este en cambio usa las mismas funciones que usa un pedido de
// cliente de verdad (generarLinkPago, guardarPedido) -- cuando pagues el
// link, el webhook real de la app (src/webhook/webhook_netpay.js, el que
// corre en Railway) va a recibir el aviso de Netpay y DISPARAR SOLO el envio
// a Telnet (enviarPedidoATelnet), exactamente como pasaria con un cliente
// real. Asi se prueba la cadena completa: Netpay -> webhook -> Telnet.
//
// IMPORTANTE -- ESTO ES UN COBRO REAL: usa el mismo NETPAY_SECRET_KEY de
// produccion que usan tus clientes. Si tu cuenta de Netpay ya esta en modo
// produccion, pagar este link cobra de verdad $39 MXN a la tarjeta que uses.
// No hay forma de hacerlo gratis sin cambiar la cuenta a modo sandbox.
//
// Antes de correrlo:
//   1. En Administración → Sucursales, busca "Sucursal de Prueba" y
//      configura: Núm. en Telnet = 203, Terminal cobro Telnet = 8, y marca
//      "Enviar a Telnet". Sin esto, el pedido se pagará bien, pero NO se
//      mandará a Telnet (el interruptor estaría apagado).
//   2. (Opcional) Cambia TELEFONO_PRUEBA abajo por tu propio numero de
//      WhatsApp (con "whatsapp:+52...") si quieres recibir tambien el
//      mensaje real de "pago confirmado" que le llega a un cliente.
//
// Uso (desde la raiz del proyecto):
//   node probar_pedido_netpay_telnet.js
// =============================================
require("dotenv").config();
const db = require("./src/db/database");
const { generarLinkPago } = require("./src/utils/netpay");

const SUCURSAL_PRUEBA = "Sucursal de Prueba";
const TELEFONO_PRUEBA = "whatsapp:+525500000000"; // cambia esto por el tuyo si quieres recibir el WhatsApp de confirmacion

async function main() {
  await db.initDB();

  const pedido = {
    id: `PED-PRUEBATELNET-${Date.now()}`,
    fecha: new Date().toISOString(),
    estado: "pendiente_pago",
    telefono_cliente: TELEFONO_PRUEBA,
    nombre_cliente: "Diego Prueba",
    sucursal: SUCURSAL_PRUEBA,
    items: [{ nombre: "Coca Cola", precio: 39, cantidad: 1 }], // clave Telnet ya confirmada (AP0137)
    tipo: "recoger",
    direccion: null,
    colonia: null,
    municipio: null,
    estado_direccion: null,
    codigo_postal: null,
    referencias: null,
    origen: "bot",
  };

  await db.guardarPedido(pedido);
  console.log(`Pedido de prueba creado en la base de datos: ${pedido.id} (sucursal: "${SUCURSAL_PRUEBA}")\n`);

  const resultado = await generarLinkPago({
    items: pedido.items,
    referencia: pedido.id,
    telefono: pedido.telefono_cliente,
    nombreCliente: pedido.nombre_cliente,
    direccion: "Prueba Interna 1",
    colonia: "Centro",
    municipio: "Ciudad de Mexico",
    estadoDireccion: "Ciudad de Mexico",
    codigoPostal: "01000",
  });

  if (!resultado.exito) {
    console.error("❌ No se pudo generar el link de pago:", resultado.error);
    process.exit(1);
  }

  console.log("⚠️  ESTO ES UN COBRO REAL (si tu cuenta ya esta en modo producción) de $39 MXN.\n");
  console.log(`✅ Link de pago:\n${resultado.linkPago}\n`);
  console.log("Abre ese link y paga con una tarjeta real. En cuanto Netpay confirme el pago, la app real (la que corre en Railway) va a:");
  console.log("  1. Marcar este pedido como pagado.");
  console.log('  2. Mandarlo automáticamente al POS de Telnet, SOLO SI ya activaste "Sucursal de Prueba" en el panel (Núm. en Telnet 203, terminal 8, "Enviar a Telnet" marcado).');
  console.log('\nRevisa la pantalla de "203 PRUEBAS" en Telnet después de pagar para confirmar que llegó.');
  process.exit(0);
}

main().catch((err) => {
  console.error("Error en la prueba:", err.message);
  process.exit(1);
});
