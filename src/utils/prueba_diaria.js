// src/utils/prueba_diaria.js
// =============================================
// NUEVO (06-oct-2026, pedido por Diego): despues del caso real donde un
// pago se confirmo pero el aviso nunca llego (el webhook de Netpay se habia
// quedado registrado a una URL vieja, sin que nadie se diera cuenta hasta
// que un cliente se quejo), Diego pidio una prueba interna diaria que
// confirme que todo el flujo sigue funcionando, y que le llegue el
// resultado por WhatsApp -- para enterarse de un problema ANTES de que un
// cliente real lo sufra, en vez de despues.
//
// Que revisa (conectividad, no un pedido real de un cliente):
//   1. Base de datos: que se pueda consultar la tabla de pedidos.
//   2. Netpay: que se pueda generar un link de pago de prueba (confirma
//      que las credenciales y el formato de la solicitud siguen validos).
//      Es una sesion de $1 MXN que nadie va a pagar -- no se guarda como
//      pedido real, no aparece en el dashboard ni en reportes.
//   3. Webhook de Netpay: se vuelve a registrar la URL actual (ya se hace
//      en cada arranque del servidor, ver index.js -- esto es un respaldo
//      extra para cuando el servidor lleva muchos dias sin reiniciarse).
//   4. WhatsApp: el reporte mismo viaja por WhatsApp a Diego, asi que si le
//      llega, ya se confirmo que Twilio funciona.
//
// Si CUALQUIER paso falla, el reporte lo dice explicitamente -- la idea es
// que un dia "todo bien" sea un mensaje corto y tranquilizador, y un dia con
// problemas se note de inmediato.
//
// NUEVO (01-dic-2026, pedido por Diego: "tengo que monitorear que no me
// quede sin fondo de dinero"): se agrega una 4ta revision, el saldo de
// Twilio (es el unico de sus servicios externos que expone una API de saldo
// -- Railway, OpenAI y Google Cloud se monitorean aparte, configurando un
// limite de gasto con alertas directo en el panel de cada uno). Consultar
// el saldo NO tiene costo -- es solo informacion de la cuenta, igual que ver
// tu saldo en un cajero.
// =============================================
const https = require("https");
const logger = require("./logger");
const db = require("../db/database");
const { generarLinkPago } = require("./netpay");
const { registrarWebhook } = require("./netpay");
const { notificarDueno } = require("./alertas");

async function revisarBaseDeDatos() {
  try {
    await db.obtenerPedidos(null, "gerente");
    return { ok: true };
  } catch (error) {
    return { ok: false, detalle: error.message };
  }
}

async function revisarNetpay() {
  try {
    const resultado = await generarLinkPago({
      items: [{ nombre: "Prueba interna diaria (ignorar)", precio: 1, cantidad: 1 }],
      referencia: `PRUEBA-DIARIA-${Date.now()}`,
      telefono: "whatsapp:+525500000000",
      nombreCliente: "Prueba Interna",
      direccion: "Prueba Interna 1",
      colonia: "Centro",
      municipio: "Ciudad de Mexico",
      estadoDireccion: "Ciudad de Mexico",
      codigoPostal: "00000",
    });
    if (resultado.exito) return { ok: true };
    return { ok: false, detalle: resultado.error };
  } catch (error) {
    return { ok: false, detalle: error.message };
  }
}

async function revisarRegistroWebhook() {
  try {
    if (!process.env.APP_PUBLIC_DOMAIN && !process.env.RAILWAY_PUBLIC_DOMAIN) {
      return { ok: false, detalle: "APP_PUBLIC_DOMAIN (ni RAILWAY_PUBLIC_DOMAIN) no esta configurada" };
    }
    const resultado = await registrarWebhook();
    if (resultado.statusCode >= 200 && resultado.statusCode < 300) return { ok: true };
    return { ok: false, detalle: `status ${resultado.statusCode}` };
  } catch (error) {
    return { ok: false, detalle: error.message };
  }
}

// Saldo minimo de Twilio (en la moneda de la cuenta, normalmente USD) antes
// de avisarle a Diego -- configurable por variable de entorno
// TWILIO_SALDO_MINIMO sin tocar codigo. Si no se configura, se usa 50 por
// default.
async function revisarSaldoTwilio() {
  try {
    const sid = process.env.TWILIO_ACCOUNT_SID;
    const token = process.env.TWILIO_AUTH_TOKEN;
    if (!sid || !token) {
      return { ok: false, detalle: "TWILIO_ACCOUNT_SID/TWILIO_AUTH_TOKEN no configurados" };
    }

    const auth = Buffer.from(`${sid}:${token}`).toString("base64");
    const resultado = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "api.twilio.com",
          path: `/2010-04-01/Accounts/${sid}/Balance.json`,
          method: "GET",
          headers: { Authorization: `Basic ${auth}` },
          timeout: 10000,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            try {
              resolve({ statusCode: res.statusCode, body: JSON.parse(data) });
            } catch (e) {
              reject(new Error("Respuesta de Twilio no es JSON valido"));
            }
          });
        }
      );
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timeout consultando saldo de Twilio"));
      });
      req.on("error", reject);
      req.end();
    });

    if (resultado.statusCode !== 200) {
      return { ok: false, detalle: `status ${resultado.statusCode}: ${resultado.body?.message || "error desconocido"}` };
    }

    const saldo = parseFloat(resultado.body.balance);
    const moneda = resultado.body.currency || "";
    const minimo = parseFloat(process.env.TWILIO_SALDO_MINIMO || "50");

    if (isNaN(saldo)) {
      return { ok: false, detalle: "No se pudo leer el saldo en la respuesta de Twilio" };
    }

    const bajo = saldo < minimo;
    return {
      ok: !bajo,
      detalle: bajo ? `Saldo bajo: $${saldo} ${moneda} (mínimo configurado: $${minimo} ${moneda})` : null,
      saldo,
      moneda,
    };
  } catch (error) {
    return { ok: false, detalle: error.message };
  }
}

async function ejecutarPruebaDiaria() {
  logger.info("Ejecutando prueba interna diaria...");

  const [bd, netpay, webhook, twilio] = await Promise.all([
    revisarBaseDeDatos(),
    revisarNetpay(),
    revisarRegistroWebhook(),
    revisarSaldoTwilio(),
  ]);

  const todoBien = bd.ok && netpay.ok && webhook.ok && twilio.ok;

  // El saldo de Twilio se muestra siempre (aunque todo este bien) -- asi
  // Diego ve el numero real cada dia, no solo cuando ya esta bajo.
  const infoSaldoTwilio = twilio.saldo !== undefined
    ? `Saldo Twilio: $${twilio.saldo} ${twilio.moneda}`
    : "Saldo Twilio: no se pudo consultar";

  let mensaje;
  if (todoBien) {
    mensaje = `✅ Prueba diaria Mr. Sushi: todo funcionando normal.\n\nBase de datos: OK\nNetpay (generar link): OK\nWebhook de Netpay: registrado OK\n${infoSaldoTwilio}`;
  } else {
    const linea = (nombre, r) => `${nombre}: ${r.ok ? "OK" : `❌ FALLO (${r.detalle})`}`;
    mensaje = `⚠️ Prueba diaria Mr. Sushi: hay un problema.\n\n${linea("Base de datos", bd)}\n${linea("Netpay (generar link)", netpay)}\n${linea("Webhook de Netpay", webhook)}\n${linea("Saldo Twilio", twilio)}\n\nRevisa esto antes de que afecte a un cliente real.`;
  }

  logger.info(`Resultado de prueba diaria: ${todoBien ? "OK" : "CON FALLOS"}`);

  // NUEVO (12-oct-2026, pedido por Diego: "no tengo un mensaje que me diga
  // que todo bien, me preocupa eso"): antes esta funcion no regresaba nada
  // -- solo mandaba el WhatsApp y ya. Ahora se regresa el detalle para que
  // el boton "Probar sistema ahora" del dashboard (ver /api/sistema/probar
  // en dashboard.js) pueda mostrarlo EN PANTALLA, sin depender de que el
  // WhatsApp llegue.
  //
  // CORREGIDO (13-oct-2026, caso real con Diego): la primera version de
  // esto solo revisaba `!!process.env.TELEFONO_DUENO` (si la variable
  // EXISTE), no si el envio de verdad funciono -- asi que cuando
  // TELEFONO_DUENO estaba mal formateado (le faltaba el "+" que exige
  // Twilio, ver normalizarWhatsapp en alertas.js) el boton decia que todo
  // estaba bien, pero el WhatsApp nunca llegaba, sin ninguna pista de por
  // que. Ahora se usa el resultado REAL de notificarDueno() (que ya
  // regresa si se pudo enviar o no, y el error exacto de Twilio si fallo).
  const resultadoWhatsapp = await notificarDueno(mensaje);
  if (!resultadoWhatsapp.enviado) {
    logger.warn("El aviso de 'todo bien' por WhatsApp no se pudo enviar: " + resultadoWhatsapp.error);
  }

  return {
    ok: todoBien,
    bd, netpay, webhook, twilio,
    mensaje,
    whatsappEnviado: resultadoWhatsapp.enviado,
    whatsappError: resultadoWhatsapp.enviado ? null : resultadoWhatsapp.error,
    // Se deja whatsappConfigurado por compatibilidad con cualquier cosa que
    // ya lo estuviera leyendo -- pero whatsappEnviado es el dato que de
    // verdad importa ahora.
    whatsappConfigurado: !!process.env.TELEFONO_DUENO,
  };
}

// Corre cada 10 min y dispara la prueba una sola vez al dia, cuando la hora
// local (America/Mexico_City) llega a HORA_OBJETIVO. No se usa un simple
// setInterval de 24h desde el arranque porque cada redeploy en Railway
// reiniciaria la cuenta desde una hora distinta -- asi siempre es a la
// misma hora, sin importar cuando reinicio el servidor.
const HORA_OBJETIVO = 8; // 8:00 AM hora de Mexico
let ultimaFechaEjecutada = null;

function horaLocalMexico() {
  // Intl con timeZone evita tener que instalar o mantener una tabla de
  // horarios de verano -- Node ya trae los datos de zonas horarias.
  const partes = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Mexico_City",
    hour: "2-digit",
    hour12: false,
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(new Date());
  const obj = {};
  for (const p of partes) obj[p.type] = p.value;
  return { hora: Number(obj.hour), fecha: `${obj.year}-${obj.month}-${obj.day}` };
}

function iniciarPruebaDiaria() {
  logger.info(`Prueba interna diaria activa -> se ejecuta ~${HORA_OBJETIVO}:00 hora CDMX, reporta por WhatsApp al dueno`);
  setInterval(async () => {
    const { hora, fecha } = horaLocalMexico();
    if (hora === HORA_OBJETIVO && ultimaFechaEjecutada !== fecha) {
      ultimaFechaEjecutada = fecha;
      try {
        await ejecutarPruebaDiaria();
      } catch (error) {
        logger.error("Error ejecutando prueba diaria: " + error.message);
      }
    }
  }, 10 * 60 * 1000);
}

module.exports = { iniciarPruebaDiaria, ejecutarPruebaDiaria };
