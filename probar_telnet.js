// probar_telnet.js
// =============================================
// Prueba manual, de una sola vez, de la conexion con el WS de Grupo Telnet
// -- manda UN pedido de prueba directo al ambiente "203 PRUEBAS" que Telnet
// tiene en su propio sistema (lo mismo que se ve en el menu de "Centro de
// Costos" de su panel). NO toca ninguna sucursal real, ni la tabla de
// pedidos de nuestra base de datos -- es una llamada aislada, pensada para
// correrla mientras tienes abierta la pantalla de "203 PRUEBAS" en el
// sistema de Telnet, y confirmar en vivo que el pedido aparece ahi.
//
// Usa como producto de prueba una Coca Cola (clave AP0137, $39) -- es una de
// las 9 claves que ya se verificaron a mano contra el catalogo real de
// Telnet (ver scripts/aplicar_claves_telnet_confirmadas.js), para que si
// algo sale mal, sepamos que NO es por una clave de producto incorrecta.
//
// Requisito antes de correrlo: que TELNET_URL, TELNET_USUARIO,
// TELNET_PASSWORD y TELNET_CLAVE_BD ya esten en tu archivo .env local (no
// hace falta esperar a que Railway redespliegue -- este script lee tu .env
// de tu computadora directamente).
//
// Uso (desde la raiz del proyecto):
//   node probar_telnet.js
// =============================================
require("dotenv").config();
const axios = require("axios");

async function main() {
  const faltan = ["TELNET_URL", "TELNET_USUARIO", "TELNET_PASSWORD", "TELNET_CLAVE_BD"].filter(
    (k) => !process.env[k]
  );
  if (faltan.length) {
    console.error(`Faltan estas variables en tu .env: ${faltan.join(", ")}. Configuralas antes de correr esta prueba.`);
    process.exit(1);
  }

  const body = {
    requestType: "pedido",
    usuario: process.env.TELNET_USUARIO,
    password: process.env.TELNET_PASSWORD,
    claveBaseDeDatos: process.env.TELNET_CLAVE_BD,
    sucursal: 203, // "203 PRUEBAS" -- el ambiente de pruebas de Telnet
    total: 39,
    // CAMBIADO (03-dic-2026, Telnet pidió probar asi): mandarlo YA pagado
    // (con tarjeta), con la terminal de cobro que nos dieron (8) para la
    // sucursal 203 -- segun Telnet, probar sin esto puede ser la causa del
    // error "No se tiene conexión con base de datos central...".
    pagada: 1,
    terminalTarjeta: 8,
    tipoVenta: "LLEVAR",
    validar: 0,
    nombre: "Prueba Mr. Sushi (ignorar)",
    referencia: `PRUEBA-TELNET-${Date.now()}`,
    telefono: "5500000000",
    productos: [{ claveProducto: "AP0137", cantidad: 1, precio: 39, concepto: "Coca Cola (prueba)" }],
  };

  // NUEVO (pedido por Diego: "como se que si tiene la url actualizada?"):
  // antes el script nunca mostraba a donde estaba mandando la peticion --
  // ahora siempre se ve en pantalla, para confirmar sin dudas que el .env
  // sí se guardó con el valor mas reciente antes de cada prueba.
  console.log(`URL que se va a usar (de tu .env): ${process.env.TELNET_URL}\n`);
  console.log("Mandando pedido de prueba a Telnet (sucursal 203 - PRUEBAS)...\n");
  console.log(JSON.stringify({ ...body, password: "***" }, null, 2));

  try {
    // Un pedido real tarda ~22 segundos (su sistema conecta por VPN con la
    // terminal fisica) -- se sube el limite para no cortarlo antes de tiempo.
    const { data } = await axios.post(process.env.TELNET_URL, body, {
      headers: { "Content-Type": "application/json" },
      timeout: 40000,
    });
    console.log("\nRespuesta de Telnet:");
    console.log(JSON.stringify(data, null, 2));

    if (data?.pedido > 0 && !data?.error) {
      console.log(
        `\n✅ Éxito -- Telnet registró el pedido como #${data.pedido}. Revisa AHORA la pantalla de "203 PRUEBAS" en su sistema para confirmar que aparece ahí, con la Coca Cola y $39.`
      );
    } else {
      console.log(`\n⚠️ Telnet respondió pero algo no salió perfecto -- revisa el mensaje de "error" de arriba.`);
    }
  } catch (error) {
    console.error("\n❌ No se pudo conectar con Telnet:");
    console.error(error.response?.data || error.message);
  }
  process.exit(0);
}

main();
