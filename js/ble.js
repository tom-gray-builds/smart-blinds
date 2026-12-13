import {
  MOTIONBLINDS,
  TUISS,
  buildMotionSetKeyCmd,
  buildStatusQuery,
  buildTuissTimestamp,
  parseResponse,
} from './protocol.js';

const connections = new Map(); // deviceId -> { device, server, cmdChar, notifyChar, protocol }
const listeners = new Map();  // deviceId -> Set<callback>
const pendingConnections = new Map();
const pendingWrites = new Map();

/**
 * Scan for blinds using Web Bluetooth.
 * Must be called from a user gesture (click/tap).
 * Finds a device advertising either supported service.
 */
export async function scanForBlinds() {
  if (!window.isSecureContext) {
    throw new Error('Web Bluetooth requires HTTPS. Open this app using the GitHub Pages HTTPS URL.');
  }
  if (!navigator.bluetooth) {
    throw new Error('Chrome Web Bluetooth is unavailable. Enable Bluetooth in Android settings, open the site in Chrome, and reload.');
  }
  if (typeof navigator.bluetooth.requestDevice !== 'function') {
    throw new Error('This browser does not expose Web Bluetooth. Update Chrome or enable Web Bluetooth in browser settings.');
  }

  const device = await navigator.bluetooth.requestDevice({
    acceptAllDevices: true,
    optionalServices: [MOTIONBLINDS.SERVICE, TUISS.SERVICE],
  });
  console.info('[BLE] Selected device:', { name: device.name, id: device.id });
  return device;
}

/**
 * Connect to a blind device and discover services.
 */
export async function connect(device) {
  const pending = pendingConnections.get(device.id);
  if (pending) {
    return pending;
  }

  if (connections.has(device.id)) {
    return connections.get(device.id);
  }

  const connectionPromise = (async () => {
    let lastError;
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        return await connectOnce(device);
      } catch (err) {
        lastError = err;
        console.warn(`[BLE] Connection attempt ${attempt} failed:`, err);
        if (device.gatt?.connected) {
          try { device.gatt.disconnect(); } catch {}
        }
        if (attempt < 3) {
          await new Promise(resolve => setTimeout(resolve, 800 * attempt));
        }
      }
    }
    throw lastError;
  })();
  pendingConnections.set(device.id, connectionPromise);
  try {
    return await connectionPromise;
  } finally {
    if (pendingConnections.get(device.id) === connectionPromise) {
      pendingConnections.delete(device.id);
    }
  }
}

async function connectOnce(device) {
  const server = await device.gatt.connect();
  console.info('[BLE] GATT connected:', device.name || device.id);

  let protocol;
  let service;
  let chars;
  let cmdChar;
  let notifyChar;

  // Probe each supported UUID directly. Some browsers throw "No Services found"
  // when getPrimaryServices() is used, even though a supported service is present.
  try {
    service = await server.getPrimaryService(MOTIONBLINDS.SERVICE);
    protocol = 'motionblinds';
  } catch (motionError) {
    try {
      service = await server.getPrimaryService(TUISS.SERVICE);
      protocol = 'tuiss';
    } catch (tuissError) {
      console.warn('[BLE] Supported service discovery failed:', {
        motion: motionError.message,
        tuiss: tuissError.message,
      });
      throw new Error('No supported Tuiss/MotionBlinds service found on the selected device');
    }
  }

  chars = await service.getCharacteristics();
  console.info('[BLE] Discovered service:', { protocol, uuid: service.uuid, characteristics: chars.map(char => char.uuid) });

  if (protocol === 'motionblinds') {
    cmdChar = chars.find(c => c.uuid === MOTIONBLINDS.CMD_CHAR);
    notifyChar = chars.find(c => c.uuid === MOTIONBLINDS.NOTIFY_CHAR);
  } else {
    notifyChar = chars.find(c => c.uuid === TUISS.NOTIFY_CHAR);
    cmdChar = chars.find(c => c.uuid === TUISS.CMD_CHAR);
  }

  console.info('[BLE] Characteristics discovered:', chars.map(({ uuid, properties }) => ({
    uuid,
    properties: {
      read: properties.read,
      write: properties.write,
      writeWithoutResponse: properties.writeWithoutResponse,
      notify: properties.notify,
      indicate: properties.indicate,
    },
  })));

  if (!cmdChar || (!cmdChar.properties.write && !cmdChar.properties.writeWithoutResponse)) {
    throw new Error(`The ${protocol} service has no writable command characteristic`);
  }
  if (!notifyChar || (!notifyChar.properties.notify && !notifyChar.properties.indicate)) {
    throw new Error(`The ${protocol} service has no notification characteristic`);
  }

  if (protocol === 'tuiss') {
    await queueWrite(device.id, cmdChar, TUISS.CONNECT_MSG);
    await queueWrite(device.id, cmdChar, buildTuissTimestamp());
    await new Promise(resolve => setTimeout(resolve, 150));
  }

  await notifyChar.startNotifications();
  notifyChar.addEventListener('characteristicvaluechanged', (event) => {
    const dataView = event.target.value;
    const parsed = parseResponse(dataView, protocol);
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

  if (protocol === 'motionblinds') {
    await queueWrite(device.id, cmdChar, buildMotionSetKeyCmd());
    await new Promise(resolve => setTimeout(resolve, 200));
  }

  return conn;
}

async function writeCharacteristic(characteristic, value) {
  if (characteristic.properties.writeWithoutResponse) {
    await characteristic.writeValueWithoutResponse(value);
  } else if (characteristic.properties.write) {
    await characteristic.writeValueWithResponse(value);
  } else {
    await characteristic.writeValueWithoutResponse(value);
  }
}

async function queueWrite(deviceId, characteristic, value) {
  const previous = pendingWrites.get(deviceId) || Promise.resolve();
  const write = previous.catch(() => {}).then(() => writeCharacteristic(characteristic, value));
  pendingWrites.set(deviceId, write);
  try {
    await write;
  } finally {
    if (pendingWrites.get(deviceId) === write) {
      pendingWrites.delete(deviceId);
    }
  }
}

/**
 * Send a command to a connected blind.
 */
export async function sendCommand(deviceId, commandBytes) {
  const pendingConnection = pendingConnections.get(deviceId);
  if (pendingConnection) await pendingConnection;

  const conn = connections.get(deviceId);
  if (!conn || !conn.server.connected) throw new Error('Not connected');
  await queueWrite(deviceId, conn.cmdChar, commandBytes);
}

/**
 * Query current status of a connected blind.
 */
export async function queryStatus(deviceId) {
  const conn = connections.get(deviceId);
  if (!conn || !conn.server.connected) throw new Error('Not connected');
  const command = conn.protocol === 'tuiss' ? TUISS.STATUS_QUERY : buildStatusQuery();
  await sendCommand(deviceId, command);
}

/**
 * Query the current position of a Tuiss blind.
 */
export async function queryPosition(deviceId) {
  const conn = connections.get(deviceId);
  if (!conn || !conn.server.connected) throw new Error('Not connected');
  if (conn.protocol !== 'tuiss') return;
  await sendCommand(deviceId, TUISS.POSITION_QUERY);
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
