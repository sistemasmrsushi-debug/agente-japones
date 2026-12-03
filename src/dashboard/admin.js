// src/dashboard/admin.js
// =============================================
// Panel de administracion: CRUD de menu, sucursales
// y usuarios del dashboard. Todo protegido con
// requireGerente (solo el rol "gerente" puede usarlo).
// =============================================
const express = require("express");
const router = express.Router();
const logger = require("../utils/logger");
const db = require("../db/database");
const { requireGerente } = require("./auth");

// ── MENU ──────────────────────────────────────────────────────────────────

router.get("/api/admin/menu", requireGerente, async (req, res) => {
  try {
    const items = await db.obtenerMenuAdmin();
    res.json(items);
  } catch (err) {
    logger.error("Error obteniendo menu: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.post("/api/admin/menu", requireGerente, async (req, res) => {
  try {
    const { categoria, nombre, precio, descripcion, orden } = req.body;
    if (!categoria || !nombre || precio === undefined)
      return res.status(400).json({ error: "Faltan campos: categoria, nombre y precio son obligatorios" });
    if (isNaN(Number(precio)) || Number(precio) < 0)
      return res.status(400).json({ error: "El precio debe ser un numero positivo" });
    const item = await db.crearItemMenu({ categoria, nombre, precio, descripcion, orden });
    res.json(item);
  } catch (err) {
    logger.error("Error creando item de menu: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.put("/api/admin/menu/:id", requireGerente, async (req, res) => {
  try {
    const { id } = req.params;
    const campos = req.body;
    if (campos.precio !== undefined && (isNaN(Number(campos.precio)) || Number(campos.precio) < 0))
      return res.status(400).json({ error: "El precio debe ser un numero positivo" });
    const item = await db.actualizarItemMenu(id, campos);
    if (!item) return res.status(404).json({ error: "Item no encontrado o sin cambios validos" });
    res.json(item);
  } catch (err) {
    logger.error("Error actualizando item de menu: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.delete("/api/admin/menu/:id", requireGerente, async (req, res) => {
  try {
    await db.eliminarItemMenu(req.params.id);
    res.json({ ok: true });
  } catch (err) {
    logger.error("Error eliminando item de menu: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

// ── SUCURSALES ────────────────────────────────────────────────────────────
// Nota: el nombre de la sucursal NO es editable desde aqui a proposito.
// El agente de IA usa el nombre para hacer match con las zonas de domicilio
// (config/restaurante.js -> zonas_domicilio). Cambiarlo aqui rompería esa
// asignacion automatica. Si necesitas renombrar una sucursal, avisale a
// quien mantiene el codigo para que actualice zonas_domicilio a la vez.

router.get("/api/admin/sucursales", requireGerente, async (req, res) => {
  try {
    const sucursales = await db.obtenerSucursales();
    res.json(sucursales);
  } catch (err) {
    logger.error("Error obteniendo sucursales: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.put("/api/admin/sucursales/:id", requireGerente, async (req, res) => {
  try {
    const { id } = req.params;
    const {
      direccion, telefono, telefono_transferencia, whatsapp, horario_apertura, horario_cierre,
      // CORREGIDO (04-dic-2026, reportado por Diego: la casilla general
      // "Activo" no se guardaba -- el botón sí la mandaba, pero esta ruta
      // nunca la leia de req.body ni la pasaba a actualizarSucursal, asi que
      // se perdia en el camino para TODAS las sucursales, no solo una. La
      // columna/el whitelist en database.js ya la aceptaban desde antes,
      // solo faltaba aqui.
      activo,
      // NUEVO (17-nov-2026, pedido por Diego): integracion con el POS de
      // Grupo Telnet -- el numero de sucursal que usa Telnet (distinto del
      // "id" interno nuestro), la terminal de cobro para pedidos pagados en
      // linea, y el interruptor para activar/desactivar el envio automatico
      // de pedidos a Telnet sucursal por sucursal (ver el comentario junto a
      // estas columnas en database.js/initDB()).
      telnet_sucursal_id, telnet_terminal_tarjeta, telnet_activo,
    } = req.body;
    if (telnet_sucursal_id !== undefined && telnet_sucursal_id !== "" && telnet_sucursal_id !== null &&
        (isNaN(Number(telnet_sucursal_id)) || Number(telnet_sucursal_id) <= 0))
      return res.status(400).json({ error: "El número de sucursal en Telnet debe ser un número mayor a 0" });
    const sucursal = await db.actualizarSucursal(id, {
      direccion, telefono, telefono_transferencia, whatsapp, horario_apertura, horario_cierre, activo,
      telnet_sucursal_id, telnet_terminal_tarjeta, telnet_activo,
    });
    if (!sucursal) return res.status(404).json({ error: "Sucursal no encontrada o sin cambios validos" });
    res.json(sucursal);
  } catch (err) {
    logger.error("Error actualizando sucursal: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

// ── USUARIOS DEL DASHBOARD ────────────────────────────────────────────────

router.get("/api/admin/usuarios", requireGerente, async (req, res) => {
  try {
    const usuarios = await db.obtenerUsuariosDashboard();
    res.json(usuarios); // nunca incluye la columna password
  } catch (err) {
    logger.error("Error obteniendo usuarios: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.post("/api/admin/usuarios", requireGerente, async (req, res) => {
  try {
    const { usuario, password, sucursal, rol, sucursales } = req.body;
    if (!usuario || !password) return res.status(400).json({ error: "Faltan usuario o contrasena" });
    if (password.length < 8) return res.status(400).json({ error: "La contrasena debe tener al menos 8 caracteres" });
    // NUEVO (26-sep-2026, pedido por Diego): roles "supervisor" y, ahora,
    // "administrativo" (solo ver/descargar, sin editar nada) -- ambos
    // necesitan al menos una sucursal asignada en el arreglo "sucursales",
    // si no el usuario quedaria sin poder ver nada (ni siquiera con el
    // filtro de "sucursal" normal, que no aplica para estos roles).
    if ((rol === "supervisor" || rol === "administrativo") && (!Array.isArray(sucursales) || !sucursales.length))
      return res.status(400).json({ error: "Selecciona al menos una sucursal" });
    const existente = await db.obtenerUsuarioDashboardPorUsuario(usuario);
    if (existente) return res.status(409).json({ error: "Ese usuario ya existe" });
    const nuevo = await db.crearUsuarioDashboard({ usuario, password, sucursal, rol, sucursales });
    res.json(nuevo);
  } catch (err) {
    logger.error("Error creando usuario: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.put("/api/admin/usuarios/:usuario/password", requireGerente, async (req, res) => {
  try {
    const { usuario } = req.params;
    const { password } = req.body;
    if (!password || password.length < 8)
      return res.status(400).json({ error: "La contrasena debe tener al menos 8 caracteres" });
    const actualizado = await db.actualizarPasswordUsuarioDashboard(usuario, password);
    if (!actualizado) return res.status(404).json({ error: "Usuario no encontrado" });
    res.json(actualizado);
  } catch (err) {
    logger.error("Error actualizando contrasena: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.delete("/api/admin/usuarios/:usuario", requireGerente, async (req, res) => {
  try {
    const { usuario } = req.params;
    if (usuario.toLowerCase() === req.sesion.usuario.toLowerCase())
      return res.status(400).json({ error: "No puedes eliminar tu propio usuario mientras tienes sesion activa" });
    await db.eliminarUsuarioDashboard(usuario);
    res.json({ ok: true });
  } catch (err) {
    logger.error("Error eliminando usuario: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

// ── CUPONES (campañas de descuento) ─────────────────────────────────────────
// El codigo NO es editable una vez creado (mismo criterio que el nombre de
// sucursal arriba: si ya se repartio/publico un codigo, cambiarlo aqui lo
// rompe). Para "borrarlo" se desactiva con el checkbox "Activo" -- asi no se
// pierde su historial de usos.

router.get("/api/admin/cupones", requireGerente, async (req, res) => {
  try {
    const cupones = await db.obtenerCupones();
    res.json(cupones);
  } catch (err) {
    logger.error("Error obteniendo cupones: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.post("/api/admin/cupones", requireGerente, async (req, res) => {
  try {
    const { codigo, porcentaje, fecha_inicio, fecha_fin, usos_maximos } = req.body;
    if (!codigo || !codigo.trim())
      return res.status(400).json({ error: "El código es obligatorio" });
    if (porcentaje === undefined || isNaN(Number(porcentaje)) || Number(porcentaje) <= 0 || Number(porcentaje) > 100)
      return res.status(400).json({ error: "El porcentaje debe ser un número entre 1 y 100" });
    if (fecha_inicio && fecha_fin && fecha_fin < fecha_inicio)
      return res.status(400).json({ error: "La fecha de fin no puede ser antes que la fecha de inicio" });
    if (usos_maximos !== undefined && usos_maximos !== null && usos_maximos !== "" &&
        (isNaN(Number(usos_maximos)) || Number(usos_maximos) <= 0 || !Number.isInteger(Number(usos_maximos))))
      return res.status(400).json({ error: "El límite de usos debe ser un número entero positivo" });

    const existente = await db.obtenerCuponPorCodigo(codigo.trim());
    if (existente) return res.status(409).json({ error: "Ese código ya existe" });

    const nuevo = await db.crearCupon({
      codigo: codigo.trim(),
      porcentaje,
      fecha_inicio: fecha_inicio || null,
      fecha_fin: fecha_fin || null,
      usos_maximos: usos_maximos || null,
    });
    res.json(nuevo);
  } catch (err) {
    logger.error("Error creando cupon: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

router.put("/api/admin/cupones/:codigo", requireGerente, async (req, res) => {
  try {
    const { codigo } = req.params;
    const { porcentaje, fecha_inicio, fecha_fin, usos_maximos, activo } = req.body;
    if (porcentaje !== undefined && (isNaN(Number(porcentaje)) || Number(porcentaje) <= 0 || Number(porcentaje) > 100))
      return res.status(400).json({ error: "El porcentaje debe ser un número entre 1 y 100" });
    if (fecha_inicio && fecha_fin && fecha_fin < fecha_inicio)
      return res.status(400).json({ error: "La fecha de fin no puede ser antes que la fecha de inicio" });
    if (usos_maximos !== undefined && usos_maximos !== null && usos_maximos !== "" &&
        (isNaN(Number(usos_maximos)) || Number(usos_maximos) <= 0 || !Number.isInteger(Number(usos_maximos))))
      return res.status(400).json({ error: "El límite de usos debe ser un número entero positivo" });

    const cupon = await db.actualizarCupon(codigo, { porcentaje, fecha_inicio, fecha_fin, usos_maximos, activo });
    if (!cupon) return res.status(404).json({ error: "Cupón no encontrado o sin cambios válidos" });
    res.json(cupon);
  } catch (err) {
    logger.error("Error actualizando cupon: " + err.message);
    res.status(500).json({ error: "Error interno" });
  }
});

module.exports = router;
