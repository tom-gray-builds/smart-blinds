import assert from 'node:assert/strict';
import { createCipheriv } from 'node:crypto';
import test from 'node:test';
import { connect, disconnect, queryPosition, queryStatus, sendCommand } from '../js/ble.js';
import { aesEcbDecrypt } from '../js/crypto.js';
import {
  buildCloseCmd,
  buildMotionSetKeyCmd,
  buildOpenCmd,
  buildPositionCmd,
  buildStatusQuery,
  buildStopCmd,
  buildTuissCloseCmd,
  buildTuissOpenCmd,
  buildTuissPositionCmd,
  buildTuissStopCmd,
  buildTuissTimestamp,
  MOTIONBLINDS,
  TUISS,
  parseResponse,
} from '../js/protocol.js';

const MOTION_KEY = new TextEncoder().encode('a3q8r8c135sqbn66');

function encryptMotionPayload(payload) {
  const cipher = createCipheriv('aes-128-ecb', Buffer.from(MOTION_KEY), null);
  return Buffer.concat([cipher.update(Buffer.from(payload)), cipher.final()]);
}

test('builds a Tuiss timestamp command', () => {
  const timestamp = buildTuissTimestamp(new Date(2026, 11, 13, 20, 45, 9));

  assert.deepEqual([...timestamp], [
    0xff, 0x78, 0xea, 0x41, 0x02, 0x00,
    0x1a, 0x0c, 0x0d, 0x14, 0x2d, 0x09,
  ]);
});

test('builds encrypted MotionBlinds commands with protocol timestamp and padding', () => {
  const now = new Date(2026, 11, 13, 20, 45, 9, 123);
  const timestamp = [0x1a, 0x0c, 0x0d, 0x14, 0x2d, 0x09, 0x00, 0x7b];
  const cases = [
    [buildOpenCmd(now), [0x03, 0x02, 0x03, 0x01, ...timestamp]],
    [buildCloseCmd(now), [0x03, 0x02, 0x03, 0x02, ...timestamp]],
    [buildStopCmd(now), [0x03, 0x02, 0x03, 0x03, ...timestamp]],
    [buildPositionCmd(75, now), [0x05, 0x02, 0x04, 0x40, 25, 0, ...timestamp]],
    [buildStatusQuery(now), [0x03, 0x05, 0x0f, 0x02, ...timestamp]],
    [buildMotionSetKeyCmd(now), [0x02, 0xc0, 0x01, ...timestamp]],
  ];

  for (const [command, plaintext] of cases) {
    assert.deepEqual([...command], [...encryptMotionPayload(plaintext)]);
  }
});

test('decrypts and parses MotionBlinds feedback and status notifications', () => {
  const feedback = Uint8Array.from(Buffer.from('244e1d963ebdc5453f43e896465b5bcf', 'hex'));
  assert.deepEqual(
    parseResponse(new DataView(feedback.buffer, feedback.byteOffset, feedback.byteLength), 'motionblinds'),
    {
      type: 'feedback',
      protocol: 'motionblinds',
      position: 11,
      tilt: 180,
      endPositionsSet: true,
    }
  );

  const status = new Uint8Array(18);
  status.set([0x12, 0x04, 0x0f, 0x02, 0x0c, 0, 50, 0]);
  status[12] = 2;
  status[17] = 0xda;
  const encryptedStatus = encryptMotionPayload(status);
  assert.deepEqual(
    parseResponse(new DataView(
      encryptedStatus.buffer,
      encryptedStatus.byteOffset,
      encryptedStatus.byteLength
    ), 'motionblinds'),
    {
      type: 'status',
      protocol: 'motionblinds',
      battery: 90,
      charging: true,
      speed: 2,
      position: 50,
      endPositionsSet: true,
    }
  );

  status[4] = 0;
  const statusWithoutLimits = encryptMotionPayload(status);
  assert.equal(
    parseResponse(new DataView(
      statusWithoutLimits.buffer,
      statusWithoutLimits.byteOffset,
      statusWithoutLimits.byteLength
    ), 'motionblinds').endPositionsSet,
    false
  );
});

test('recognizes the TS5200 Tuiss status response', () => {
  const response = parseResponse(new DataView(Uint8Array.from([
    0xff, 0x01, 0x02, 0x03, 0xd4, 0x00, 0x00,
  ]).buffer));

  assert.deepEqual(response, {
    type: 'status',
    protocol: 'tuiss',
    batteryLow: false,
  });
  assert.deepEqual([...TUISS.STATUS_QUERY], [0xff, 0x78, 0xea, 0x41, 0xf0, 0x03, 0x01]);
});

test('recognizes TS5200 D2 status responses with battery level', () => {
  const response = parseResponse(new DataView(Uint8Array.from([
    0xff, 0x01, 0x02, 0x03, 0xd2, 0x02, 0x62, 0xdb, 0x03,
  ]).buffer));

  assert.deepEqual(response, {
    type: 'status',
    protocol: 'tuiss',
    battery: 98,
    batteryLow: false,
  });
});

test('parses a Tuiss position response as percentage open', () => {
  const response = parseResponse(new DataView(Uint8Array.from([
    0xff, 0x78, 0xea, 0x41, 0xd1, 0x03, 0x01, 0xf4, 0x01,
  ]).buffer));

  assert.deepEqual(response, {
    type: 'position',
    protocol: 'tuiss',
    position: 50,
  });
  assert.deepEqual([...TUISS.POSITION_QUERY], [0xff, 0x78, 0xea, 0x41, 0xd1, 0x03, 0x01]);
});

test('recognizes captured TS5200 D2 status variants', () => {
  for (const frame of [
    [0xff, 0x01, 0x02, 0x03, 0xd2, 0x02, 0x61, 0xd2, 0x03],
    [0xff, 0x01, 0x02, 0x03, 0xd2, 0x02, 0x62, 0xd8, 0x03],
  ]) {
    const response = parseResponse(new DataView(Uint8Array.from(frame).buffer));
    assert.equal(response.type, 'status');
    assert.equal(response.protocol, 'tuiss');
  }
});

test('builds Tuiss open, close, stop, and position commands', () => {
  assert.deepEqual([...buildTuissOpenCmd()], [0xff, 0x78, 0xea, 0x41, 0xbf, 0x03, 0x00, 0x00]);
  assert.deepEqual([...buildTuissCloseCmd()], [0xff, 0x78, 0xea, 0x41, 0xbf, 0x03, 0xe8, 0x03]);
  assert.deepEqual([...buildTuissStopCmd()], [0xff, 0x78, 0xea, 0x41, 0x5f, 0x03, 0x01]);
  assert.deepEqual([...buildTuissPositionCmd(50)], [0xff, 0x78, 0xea, 0x41, 0xbf, 0x03, 0xf4, 0x01]);
});

test('connects to Tuiss with its handshake, timestamp, and status query', async () => {
  const writes = [];
  const operations = [];
  let writeWithResponseCount = 0;
  let writeWithoutResponseCount = 0;
  let activeWrites = 0;
  let overlappingWrites = false;
  let connectionCount = 0;
  const commandCharacteristic = {
    uuid: TUISS.CMD_CHAR,
    properties: { write: true, writeWithoutResponse: true },
    writeValueWithResponse: async value => {
      writeWithResponseCount++;
      activeWrites++;
      if (activeWrites > 1) overlappingWrites = true;
      await new Promise(resolve => setTimeout(resolve, 2));
      writes.push([...value]);
      operations.push([...value]);
      activeWrites--;
    },
    writeValueWithoutResponse: async value => {
      writeWithoutResponseCount++;
      activeWrites++;
      if (activeWrites > 1) overlappingWrites = true;
      await new Promise(resolve => setTimeout(resolve, 2));
      writes.push([...value]);
      operations.push([...value]);
      activeWrites--;
    },
  };
  const notifyCharacteristic = {
    uuid: TUISS.NOTIFY_CHAR,
    properties: { notify: true },
    startNotifications: async () => {
      operations.push('start-notifications');
      return notifyCharacteristic;
    },
    addEventListener() {},
  };
  const service = {
    getCharacteristics: async () => [commandCharacteristic, notifyCharacteristic],
  };
  const server = {
    connected: true,
    connect: async () => server,
    getPrimaryService: async uuid => {
      if (uuid === TUISS.SERVICE) return service;
      throw new Error('Service not found');
    },
    disconnect() {
      server.connected = false;
    },
  };
  const device = {
    id: 'ts5200-test',
    name: 'TS5200',
    gatt: { connect: async () => {
      connectionCount++;
      return server;
    } },
    addEventListener() {},
    removeEventListener() {},
  };

  const [firstConnection, secondConnection] = await Promise.all([
    connect(device),
    connect(device),
  ]);
  assert.equal(firstConnection, secondConnection);
  await Promise.all([
    queryStatus(device.id),
    sendCommand(device.id, new Uint8Array([0x01])),
  ]);
  await queryPosition(device.id);

  assert.deepEqual(writes[0], [...TUISS.CONNECT_MSG]);
  assert.deepEqual(writes[1].slice(0, 6), [0xff, 0x78, 0xea, 0x41, 0x02, 0x00]);
  assert.deepEqual(writes[2], [...TUISS.STATUS_QUERY]);
  assert.deepEqual(writes[3], [0x01]);
  assert.deepEqual(writes[4], [...TUISS.POSITION_QUERY]);
  assert.deepEqual(operations.slice(0, 3), [
    [...TUISS.CONNECT_MSG],
    writes[1],
    'start-notifications',
  ]);
  assert.equal(connectionCount, 1);
  assert.equal(overlappingWrites, false);
  assert.equal(writeWithResponseCount, 0);
  assert.equal(writeWithoutResponseCount, 5);
  disconnect(device.id);
});

test('initializes MotionBlinds after enabling notifications', async () => {
  const writes = [];
  const operations = [];
  const commandCharacteristic = {
    uuid: MOTIONBLINDS.CMD_CHAR,
    properties: { write: true, writeWithoutResponse: true },
    writeValueWithoutResponse: async value => {
      writes.push([...value]);
      operations.push('set-key');
    },
    writeValueWithResponse: async () => {
      assert.fail('MotionBlinds commands should use write without response');
    },
  };
  const notifyCharacteristic = {
    uuid: MOTIONBLINDS.NOTIFY_CHAR,
    properties: { notify: true },
    startNotifications: async () => {
      operations.push('start-notifications');
      return notifyCharacteristic;
    },
    addEventListener() {},
  };
  const service = {
    getCharacteristics: async () => [commandCharacteristic, notifyCharacteristic],
  };
  const server = {
    connected: true,
    getPrimaryService: async uuid => {
      if (uuid === MOTIONBLINDS.SERVICE) return service;
      throw new Error('Service not found');
    },
    disconnect() {
      server.connected = false;
    },
  };
  const device = {
    id: 'motionblinds-test',
    name: 'MotionBlinds',
    gatt: { connect: async () => server },
    addEventListener() {},
    removeEventListener() {},
  };

  const connection = await connect(device);
  assert.equal(connection.protocol, 'motionblinds');
  assert.deepEqual(operations, ['start-notifications', 'set-key']);
  const plaintext = aesEcbDecrypt(MOTION_KEY, Uint8Array.from(writes[0]));
  assert.deepEqual([...plaintext.slice(0, 3)], [0x02, 0xc0, 0x01]);
  disconnect(device.id);
});
