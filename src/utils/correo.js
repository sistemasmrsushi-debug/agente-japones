// src/utils/correo.js
// =============================================
// Envio de correo via Resend (resend.com), usado para la prueba interna
// diaria del sistema (ver prueba_diaria.js). Antes ese aviso se mandaba por
// SMS, pero cada mensaje costaba entre $0.75 y $0.90 USD -- los emojis
// (⚠️❌✅) forzaban una codificacion de SMS mas cara (67 caracteres por
// "pedazo" en vez de 160), y a eso se le suma la tarifa de SMS
// internacional de EE.UU. a Mexico (hallazgo real con Diego, 05-dic-2026,
// tras notar que el saldo de Twilio bajaba casi $2 USD en un dia de
// pruebas). Como la prueba diaria es solo informativa -- no es una
// emergencia durante un pedido real de un cliente -- se cambia a correo,
// que es gratis (el plan gratis de Resend permite 3,000 correos al mes /
// 100 al dia, de sobra para 1 al dia).
//
// Las alertas en TIEMPO REAL durante un pedido real (ver alertas.js,
// notificarDueno) siguen siendo por SMS a proposito -- ahi si justifica el
// costo, porque es una emergencia que puede estar afectando a un cliente en
// ese momento y necesita llegarle a Diego de inmediato, no cuando revise su
// correo.
//
// Requiere dos variables de entorno en Railway:
//   RESEND_API_KEY -- la llave de tu cuenta de Resend (Dashboard -> API Keys)
//   CORREO_DUENO    -- el correo de Diego donde debe llegar el aviso
// Sin verificar un dominio propio en Resend, solo se puede mandar correo AL
// MISMO correo con el que te registraste en Resend (restriccion de su plan
// gratis) -- por eso CORREO_DUENO debe ser ese mismo correo.
//
// Si falta cualquiera de las 2 variables, se deja constancia en los logs y
// se regresa { enviado: false }, igual que notificarDueno() -- nunca debe
// bloquear ni tronar el resto del sistema.
// =============================================
const https = require("https");
const logger = require("./logger");

async function notificarDuenoPorCorreo(asunto, cuerpoTexto) {
  try {
    const apiKey = process.env.RESEND_API_KEY;
    const correoDueno = process.env.CORREO_DUENO;

    if (!apiKey) {
      logger.warn("RESEND_API_KEY no configurada -- no se pudo enviar el correo: " + asunto);
      return { enviado: false, error: "RESEND_API_KEY no esta configurada en Railway (Variables)." };
    }
    if (!correoDueno) {
      logger.warn("CORREO_DUENO no configurada -- no se pudo enviar el correo: " + asunto);
      return { enviado: false, error: "CORREO_DUENO no esta configurada en Railway (Variables)." };
    }

    const body = JSON.stringify({
      // onboarding@resend.dev es el remitente de prueba que da Resend sin
      // necesidad de verificar un dominio propio -- suficiente para esto.
      from: "Mr. Sushi <onboarding@resend.dev>",
      to: [correoDueno],
      subject: asunto,
      text: cuerpoTexto,
    });

    const resultado = await new Promise((resolve, reject) => {
      const req = https.request(
        {
          hostname: "api.resend.com",
          path: "/emails",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Authorization": `Bearer ${apiKey}`,
            "Content-Length": Buffer.byteLength(body),
          },
          timeout: 10000,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => resolve({ statusCode: res.statusCode, body: data }));
        }
      );
      req.on("timeout", () => {
        req.destroy();
        reject(new Error("Timeout conectando con Resend (10s)"));
      });
      req.on("error", reject);
      req.write(body);
      req.end();
    });

    if (resultado.statusCode >= 200 && resultado.statusCode < 300) {
      logger.info("Correo enviado al dueno: " + asunto);
      return { enviado: true };
    }

    logger.error(`Resend rechazo el correo (status ${resultado.statusCode}): ${resultado.body}`);
    return {
      enviado: false,
      error: `Resend respondio ${resultado.statusCode}: ${resultado.body.substring(0, 200)}`,
    };
  } catch (error) {
    // Un correo que falla nunca debe tumbar el flujo del sistema -- solo se
    // registra en los logs, igual que notificarDueno() por SMS.
    logger.error("Error enviando correo al dueno: " + error.message);
    return { enviado: false, error: error.message };
  }
}

module.exports = { notificarDuenoPorCorreo };
