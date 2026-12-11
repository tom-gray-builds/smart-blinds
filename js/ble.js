import { MOTIONBLINDS, TUISS, buildStatusQuery, parseResponse } from './protocol.js';

const connections = new Map(); // deviceId -> { device, server, cmdChar, notifyChar, protocol }
const listeners = new Map();  // deviceId -> Set<callback>

/**
 * Scan for blinds using Web Bluetooth.
 * Must be called from a user gesture (click/tap).
 * Finds a device advertising either supported service.
 */
export async function scanForBlinds() {
  const device = await navigator.bluetooth.requestDevice({
    filters: [
      { services: [MOTIONBLINDS.SERVICE] },
      { services: [TUISS.SERVICE] },
    ],
    optionalServices: [MOTIONBLINDS.SERVICE, TUISS.SERVICE],
  });
  return device;
}

/**
 * Return a previously authorized device when the browser still remembers it.
 */
export async function getRememberedDevice(deviceId) {
  if (!deviceId || !navigator.bluetooth.getDevices) return null;
  const devices = await navigator.bluetooth.getDevices();
  return devices.find(device => device.id === deviceId) || null;
}

/**
 * Connect to a blind device and discover services.
 */
export async function connect(device) {
  if (connections.has(device.id)) {
    return connections.get(device.id);
  }

  const server = await device.gatt.connect();
  const services = await server.getPrimaryServices();
  const serviceIds = new Set(services.map(service => service.uuid));
  let protocol;
  let service;
  let cmdChar;
  let notifyChar;

  if (serviceIds.has(MOTIONBLINDS.SERVICE)) {
    protocol = 'motionblinds';
    service = await server.getPrimaryService(MOTIONBLINDS.SERVICE);
    cmdChar = await service.getCharacteristic(MOTIONBLINDS.CMD_CHAR);
    notifyChar = await service.getCharacteristic(MOTIONBLINDS.NOTIFY_CHAR);
  } else if (serviceIds.has(TUISS.SERVICE)) {
    protocol = 'tuiss';
    service = await server.getPrimaryService(TUISS.SERVICE);
    const chars = await service.getCharacteristics();
    notifyChar = chars.find(c => c.uuid === TUISS.NOTIFY_CHAR);
    cmdChar = chars.find(c => c.properties.write || c.properties.writeWithoutResponse);
  } else {
    throw new Error('Selected device does not advertise a supported Tuiss/MotionBlinds service');
  }

  if (!cmdChar || (!cmdChar.properties.write && !cmdChar.properties.writeWithoutResponse)) {
    throw new Error(`The ${protocol} service has no writable command characteristic`);
  }
  if (!notifyChar || (!notifyChar.properties.notify && !notifyChar.properties.indicate)) {
    throw new Error(`The ${protocol} service has no notification characteristic`);
  }

  await notifyChar.startNotifications();
  notifyChar.addEventListener('characteristicvaluechanged', (event) => {
    const dataView = event.target.value;
    const parsed = parseResponse(dataView);
    const cbs = listeners.get(device.id);
    if (cbs) {
      for (const cb of cbs) {
        cb(parsed);
      }
    }
  });

  const conn = { device, server, cmdChar, notifyChar, protocol };
  connections.set(device.id, conn);
  const handleDisconnect = () => {
    device.removeEventListener('gattserverdisconnected', handleDisconnect);
    connections.delete(device.id);
    const cbs = listeners.get(device.id);
    if (cbs) {
      for (const cb of cbs) {
        cb({ type: 'disconnected' });
      }
    }
  };
  conn.handleDisconnect = handleDisconnect;
  device.addEventListener('gattserverdisconnected', handleDisconnect);

  if (protocol === 'tuiss') {
    await writeCharacteristic(cmdChar, TUISS.CONNECT_MSG);
  }

  return conn;
}

async function writeCharacteristic(characteristic, value) {
  if (characteristic.properties.writeWithoutResponse) {
    await characteristic.writeValueWithoutResponse(value);
  } else {
    await characteristic.writeValueWithResponse(value);
  }
}

/**
 * Send a command to a connected blind.
 */
export async function sendCommand(deviceId, commandBytes) {
  const conn = connections.get(deviceId);
  if (!conn || !conn.server.connected) throw new Error('Not connected');
  await writeCharacteristic(conn.cmdChar, commandBytes);
}

/**
 * Query current status of a connected blind.
 */
export async function queryStatus(deviceId) {
  await sendCommand(deviceId, buildStatusQuery());
}

/**
 * Disconnect from a blind.
 */
export function disconnect(deviceId) {
  const conn = connections.get(deviceId);
  if (conn && conn.server.connected) {
    conn.server.disconnect();
  }
  if (conn) conn.device.removeEventListener('gattserverdisconnected', conn.handleDisconnect);
  connections.delete(deviceId);
}

/**
 * Register a callback for notifications from a blind.
 */
export function onNotification(deviceId, callback) {
  if (!listeners.has(deviceId)) {
    listeners.set(deviceId, new Set());
  }
  listeners.get(deviceId).add(callback);
  return () => listeners.get(deviceId).delete(callback);
}

/**
 * Check if a device is currently connected.
 */
export function isConnected(deviceId) {
  const conn = connections.get(deviceId);
  return conn && conn.server.connected;
}

/**
 * Get the protocol type for a connected device.
 */
export function getProtocol(deviceId) {
  const conn = connections.get(deviceId);
  return conn ? conn.protocol : null;
}
