import { aesEcbDecrypt, aesEcbEncrypt } from './crypto.js';

// MotionBlinds BLE protocol constants
const AES_KEY = new TextEncoder().encode('a3q8r8c135sqbn66');

const MOTIONBLINDS = {
  SERVICE: 'd973f2e0-b19e-11e2-9e96-0800200c9a66',
  CMD_CHAR: 'd973f2e2-b19e-11e2-9e96-0800200c9a66',
  NOTIFY_CHAR: 'd973f2e1-b19e-11e2-9e96-0800200c9a66',
};

const TUISS = {
  SERVICE: '00010203-0405-0607-0809-0a0b0c0d1910',
  CMD_CHAR: '00010405-0405-0607-0809-0a0b0c0d1910',
  NOTIFY_CHAR: '00010304-0405-0607-0809-0a0b0c0d1910',
  CONNECT_MSG: new Uint8Array([0xff,0x03,0x03,0x03,0x03,0x78,0x78,0x78,0x78,0x78,0x78]),
  STATUS_QUERY: new Uint8Array([0xff,0x78,0xea,0x41,0xf0,0x03,0x01]),
  POSITION_QUERY: new Uint8Array([0xff,0x78,0xea,0x41,0xd1,0x03,0x01]),
  STOP: new Uint8Array([0xff,0x78,0xea,0x41,0x5f,0x03,0x01]),
};

// Command prefixes
const CMD = {
  OPEN:         [0x03,0x02,0x03,0x01],
  CLOSE:        [0x03,0x02,0x03,0x02],
  STOP:         [0x03,0x02,0x03,0x03],
  FAVORITE:     [0x03,0x02,0x03,0x06],
  POSITION:     [0x05,0x02,0x04,0x40],
  STATUS_QUERY: [0x03,0x05,0x0f,0x02],
  SET_KEY:      [0x02,0xc0,0x01],
};

function motionTimestamp(now) {
  const milliseconds = now.getMilliseconds();
  return new Uint8Array([
    now.getFullYear() % 100,
    now.getMonth() + 1,
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
    milliseconds >> 8,
    milliseconds & 0xff,
  ]);
}

function buildMotionCommand(prefix, extraBytes = [], now = new Date()) {
  const message = new Uint8Array(prefix.length + extraBytes.length + 8);
  message.set(prefix, 0);
  message.set(extraBytes, prefix.length);
  message.set(motionTimestamp(now), prefix.length + extraBytes.length);

  const paddingLength = 16 - (message.length % 16);
  if (message.length + paddingLength > 16) {
    throw new RangeError('MotionBlinds command exceeds one encrypted block');
  }
  const padded = new Uint8Array(16);
  padded.set(message);
  padded.fill(paddingLength, message.length);
  return aesEcbEncrypt(AES_KEY, padded);
}

export function buildOpenCmd(now) {
  return buildMotionCommand(CMD.OPEN, [], now);
}

export function buildCloseCmd(now) {
  return buildMotionCommand(CMD.CLOSE, [], now);
}

export function buildStopCmd(now) {
  return buildMotionCommand(CMD.STOP, [], now);
}

export function buildFavoriteCmd(now) {
  return buildMotionCommand(CMD.FAVORITE, [], now);
}

export function buildPositionCmd(openPercent, now) {
  const pct = Math.max(0, Math.min(100, Math.round(openPercent)));
  return buildMotionCommand(CMD.POSITION, [100 - pct, 0x00], now);
}

export function buildStatusQuery(now) {
  return buildMotionCommand(CMD.STATUS_QUERY, [], now);
}

export function buildMotionSetKeyCmd(now) {
  return buildMotionCommand(CMD.SET_KEY, [], now);
}

export function buildTuissTimestamp(now = new Date()) {
  return new Uint8Array([
    0xff, 0x78, 0xea, 0x41, 0x02, 0x00,
    (now.getFullYear() - 2000) & 0xff,
    now.getMonth() + 1,
    now.getDate(),
    now.getHours(),
    now.getMinutes(),
    now.getSeconds(),
  ]);
}

export function buildTuissPositionCmd(openPercent) {
  const percent = Math.max(0, Math.min(100, Math.round(openPercent)));
  const blindPosition = Math.round((100 - percent) * 10);
  return new Uint8Array([
    0xff, 0x78, 0xea, 0x41, 0xbf, 0x03,
    blindPosition & 0xff,
    (blindPosition >> 8) & 0xff,
  ]);
}

export function buildTuissOpenCmd() {
  return buildTuissPositionCmd(100);
}

export function buildTuissCloseCmd() {
  return buildTuissPositionCmd(0);
}

export function buildTuissStopCmd() {
  return TUISS.STOP;
}

function rawHex(dataView) {
  const bytes = [];
  for (let i = 0; i < dataView.byteLength; i++) {
    bytes.push(dataView.getUint8(i).toString(16).padStart(2, '0'));
  }
  return bytes.join(' ');
}

function decryptMotionResponse(dataView) {
  const ciphertext = new Uint8Array(
    dataView.buffer,
    dataView.byteOffset,
    dataView.byteLength
  );
  const plaintext = aesEcbDecrypt(AES_KEY, ciphertext);
  const paddingLength = plaintext[plaintext.length - 1];
  if (paddingLength < 1 || paddingLength > 16) {
    throw new Error('Invalid MotionBlinds padding');
  }
  for (let i = plaintext.length - paddingLength; i < plaintext.length; i++) {
    if (plaintext[i] !== paddingLength) {
      throw new Error('Invalid MotionBlinds padding');
    }
  }
  return plaintext.subarray(0, plaintext.length - paddingLength);
}

/**
 * Parse a notification response from the blind.
 * MotionBlinds notifications are AES encrypted; Tuiss notifications are raw.
 */
export function parseResponse(dataView, protocol) {
  if (protocol === 'motionblinds') {
    try {
      const plaintext = decryptMotionResponse(dataView);
      dataView = new DataView(
        plaintext.buffer,
        plaintext.byteOffset,
        plaintext.byteLength
      );
    } catch (error) {
      return {
        type: 'unknown',
        protocol: 'motionblinds',
        raw: rawHex(dataView),
        error: error.message,
      };
    }
  }

  if (dataView.byteLength < 4) return null;

  const b0 = dataView.getUint8(0);
  const b1 = dataView.getUint8(1);
  const b2 = dataView.getUint8(2);
  const b3 = dataView.getUint8(3);

  // Tuiss position response: FF 78 EA 41 D1 03 01 [position LE]
  if (b0 === 0xff && b1 === 0x78 && b2 === 0xea && b3 === 0x41 &&
      dataView.byteLength >= 9 &&
      dataView.getUint8(4) === 0xd1 &&
      dataView.getUint8(5) === 0x03 &&
      dataView.getUint8(6) === 0x01) {
    const rawPosition = dataView.getUint16(7, true);
    if (rawPosition > 1000) return null;
    return {
      type: 'position',
      protocol: 'tuiss',
      position: 100 - rawPosition / 10,
    };
  }

  // Tuiss battery/status response: FF 01 02 03 D2/D4 [battery state] ...
  if (b0 === 0xff && b1 === 0x01 && b2 === 0x02 && b3 === 0x03 &&
      dataView.byteLength >= 5) {
    const statusMarker = dataView.getUint8(4);
    if (statusMarker === 0xd2) {
      const battery = dataView.byteLength >= 7 &&
        dataView.getUint8(5) === 0x02 &&
        dataView.getUint8(6) <= 100
        ? dataView.getUint8(6)
        : undefined;
      return {
        type: 'status',
        protocol: 'tuiss',
        ...(battery !== undefined && battery <= 100 ? { battery } : {}),
        batteryLow: battery !== undefined && battery <= 100 ? battery < 20 : false,
      };
    }
    if (statusMarker === 0xd4) {
      return {
        type: 'status',
        protocol: 'tuiss',
        batteryLow: dataView.byteLength < 6 || dataView.getUint8(5) >= 10,
      };
    }
  }

  // Feedback response: 07 04 04 02
  if (b0 === 0x07 && b1 === 0x04 && b2 === 0x04 && b3 === 0x02 && dataView.byteLength >= 8) {
    return {
      type: 'feedback',
      protocol: 'motionblinds',
      position: 100 - dataView.getUint8(6),
      tilt: dataView.getUint8(7),
      endPositionsSet: (dataView.getUint8(4) & 0x0c) === 0x0c,
    };
  }

  // Status response: 12 04 0f 02
  if (b0 === 0x12 && b1 === 0x04 && b2 === 0x0f && b3 === 0x02 && dataView.byteLength >= 18) {
    const batteryByte = dataView.getUint8(17);
    const battery = Math.min(batteryByte & 0x7f, 100);
    const position = dataView.getUint8(6);
    if (battery > 100 || position > 100) return null;
    return {
      type: 'status',
      protocol: 'motionblinds',
      battery,
      charging: !!(batteryByte & 0x80),
      speed: dataView.getUint8(12),
      position: 100 - position,
      endPositionsSet: (dataView.getUint8(4) & 0x0c) === 0x0c,
    };
  }

  return { type: 'unknown', protocol, raw: rawHex(dataView) };
}

export { MOTIONBLINDS, TUISS };
