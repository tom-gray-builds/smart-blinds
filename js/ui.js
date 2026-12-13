import * as ble from './ble.js';
import * as protocol from './protocol.js';
import * as storage from './storage.js';

const blindsList = document.getElementById('blinds-list');
const settingsPanel = document.getElementById('settings-panel');
const debugLog = document.getElementById('debug-log');
const debugOutput = document.getElementById('debug-output');

// Track UI state per blind
const blindState = new Map(); // id -> { position, battery, connected }
const notificationUnsubscribers = new Map();
const bulkOpenButton = document.getElementById('btn-open-all');
const bulkCloseButton = document.getElementById('btn-close-all');

function defaultState() {
  return { position: null, battery: null, charging: false, connected: false, verified: false, controlReady: false, connecting: false, deviceId: null, device: null };
}

export function log(msg) {
  if (!debugOutput) return;
  const line = `[${new Date().toLocaleTimeString()}] ${msg}`;
  debugOutput.textContent = line + '\n' + debugOutput.textContent;
  // Keep last 50 lines
  const lines = debugOutput.textContent.split('\n');
  if (lines.length > 50) {
    debugOutput.textContent = lines.slice(0, 50).join('\n');
  }
}

function getState(id) {
  if (!blindState.has(id)) {
    blindState.set(id, defaultState());
  }
  return blindState.get(id);
}

function updateConnectionStatus(id, connected) {
  const state = getState(id);
  state.connected = connected;
  const card = document.getElementById(`blind-${id}`);
  if (!card) return;

  const dot = card.querySelector('.status-dot');
  const statusText = card.querySelector('.status-text');
  const controls = card.querySelector('.blind-controls');
  const connectBtn = card.querySelector('.btn-connect');
  const pairBtn = card.querySelector('.btn-pair');

  dot.className = `status-dot ${state.verified && connected ? 'connected' : connected || state.connecting ? 'connecting' : 'disconnected'}`;
  statusText.textContent = state.verified
    ? !state.controlReady ? 'Movement limits required' : connected ? 'Verified' : state.connecting ? 'Reconnecting...' : 'Paired; reconnects on use'
    : connected ? 'Verifying device...' : state.connecting ? 'Connecting...' : 'Disconnected';

  if (controls) controls.style.display = state.verified && state.controlReady ? '' : 'none';
  if (connectBtn) {
    connectBtn.textContent = state.connecting ? 'Connecting...' : connected || state.verified ? 'Reconnect' : 'Connect';
    connectBtn.disabled = state.connecting;
  }
  if (pairBtn) pairBtn.disabled = state.connecting;
  updateBulkControls();
}

function updateBulkControls() {
  const blinds = storage.getBlinds();
  const ready = blinds.length > 0 && blinds.every(blind => {
    const state = getState(blind.id);
    return state.verified && state.controlReady && state.deviceId && state.device;
  });
  bulkOpenButton.disabled = !ready;
  bulkCloseButton.disabled = !ready;
}

function setConnecting(id, connecting) {
  const state = getState(id);
  state.connecting = connecting;
  updateConnectionStatus(id, state.connected);
}

function updatePosition(id, position) {
  const state = getState(id);
  state.position = position;
  const card = document.getElementById(`blind-${id}`);
  if (!card) return;

  const slider = card.querySelector('.position-slider');
  const label = card.querySelector('.position-label');
  if (slider && !slider.matches(':active')) {
    slider.value = position;
  }
  if (label) {
    label.textContent = `${position}%`;
  }
}

function updateBattery(id, battery, charging) {
  const state = getState(id);
  state.battery = battery;
  state.charging = charging;
  const card = document.getElementById(`blind-${id}`);
  if (!card) return;
  const batteryEl = card.querySelector('.battery-info');
  if (batteryEl) {
    batteryEl.textContent = `Battery ${battery}%${charging ? ' (charging)' : ''}`;
    batteryEl.style.display = '';
  }
}

function updateBatteryCondition(id, batteryLow) {
  const card = document.getElementById(`blind-${id}`);
  const batteryEl = card?.querySelector('.battery-info');
  if (batteryEl) {
    batteryEl.textContent = batteryLow ? 'Battery low' : 'Battery OK';
    batteryEl.style.display = '';
  }
}

async function handleConnect(blind, deviceRequest) {
  const card = document.getElementById(`blind-${blind.id}`);
  const connectBtn = card?.querySelector('.btn-connect');
  let device;
  let unsubscribe;
  let verificationTimer;
  setConnecting(blind.id, true);
  try {
    log(`Choose the device assigned to ${blind.referenceMac}`);
    device = await deviceRequest;

    const alreadyAssigned = storage.getBlinds().find(item =>
      item.referenceMac !== blind.referenceMac && item.deviceId === device.id
    );
    if (alreadyAssigned) {
      throw new Error(`This device is already assigned to ${alreadyAssigned.name}; unpair it before reassignment`);
    }

    const state = getState(blind.id);
    if (state.deviceId && state.deviceId !== device.id) {
      state.verified = false;
      state.controlReady = false;
      state.device = null;
      const previousUnsubscribe = notificationUnsubscribers.get(blind.referenceMac);
      if (previousUnsubscribe) previousUnsubscribe();
      notificationUnsubscribers.delete(blind.referenceMac);
      ble.disconnect(state.deviceId);
      state.deviceId = null;
      updateConnectionStatus(blind.id, false);
    }

    log(`Selected ${device.name || 'Unnamed BLE device'} for ${blind.referenceMac}; checking service and protocol...`);

    const conn = await ble.connect(device);
    if (blind.protocol && blind.protocol !== conn.protocol) {
      throw new Error(`Protocol changed from ${blind.protocol} to ${conn.protocol}; refusing control`);
    }
    getState(blind.id).deviceId = device.id;
    getState(blind.id).device = device;

    const statusPromise = new Promise((resolve, reject) => {
      verificationTimer = setTimeout(() => reject(new Error('No valid status response; controls remain locked')), 10000);
      unsubscribe = ble.onNotification(device.id, (data) => {
        if (!data) return;
        if (data.type === 'disconnected') {
          updateConnectionStatus(blind.id, false);
          log(`${blind.name} disconnected`);
          reject(new Error(`${blind.name} disconnected while verifying status`));
          return;
        }
        log(`${blind.name}: ${JSON.stringify(data)}`);
        if (data.type === 'feedback') {
          updatePosition(blind.id, data.position);
          if (data.protocol === 'motionblinds') {
            getState(blind.id).controlReady = data.endPositionsSet;
            updateConnectionStatus(blind.id, true);
          }
        } else if (data.type === 'position') {
          updatePosition(blind.id, data.position);
          log(`${blind.name} position: ${data.position.toFixed(1)}% open`);
        } else if (data.type === 'status') {
          const state = getState(blind.id);
          state.verified = true;
          state.controlReady = data.protocol !== 'motionblinds' || data.endPositionsSet;
          if (data.position !== undefined) updatePosition(blind.id, data.position);
          if (data.battery !== undefined) updateBattery(blind.id, data.battery, data.charging);
          else if (data.batteryLow !== undefined) updateBatteryCondition(blind.id, data.batteryLow);
          updateConnectionStatus(blind.id, true);
          if (data.protocol === 'motionblinds' && !state.controlReady) {
            log(`${blind.name}: movement limits are not set; commission the motor in the MotionBlinds app`);
          }
          resolve(data);
        }
      });
    });
    const oldUnsubscribe = notificationUnsubscribers.get(blind.referenceMac);
    if (oldUnsubscribe) oldUnsubscribe();
    notificationUnsubscribers.set(blind.referenceMac, unsubscribe);

    updateConnectionStatus(blind.id, true);
    await ble.queryStatus(device.id);
    setTimeout(() => {
      if (ble.isConnected(device.id) && !getState(blind.id).verified) {
        ble.queryStatus(device.id).catch(err =>
          log(`Status retry failed for ${blind.name}: ${err.message}`)
        );
      }
    }, 750);
    setTimeout(() => {
      if (ble.isConnected(device.id) && !getState(blind.id).verified) {
        ble.queryStatus(device.id).catch(err =>
          log(`Status retry failed for ${blind.name}: ${err.message}`)
        );
      }
    }, 2250);
    await statusPromise;
    await ble.queryPosition(device.id);
    storage.saveBlind({ ...blind, deviceId: device.id, protocol: conn.protocol });
    log(`${blind.name} verified: ${blind.referenceMac}, ${conn.protocol}`);
  } catch (err) {
    const message = err?.message || String(err);
    log(`Connection/verification failed for ${blind.name}: ${message}`);
    window.alert(`Bluetooth pairing failed: ${message}`);
    getState(blind.id).verified = false;
    getState(blind.id).controlReady = false;
    getState(blind.id).device = device || getState(blind.id).device;
    if (unsubscribe) unsubscribe();
    notificationUnsubscribers.delete(blind.referenceMac);
    if (device && ble.isConnected(device.id)) ble.disconnect(device.id);
    else if (device?.gatt?.connected) device.gatt.disconnect();
    updateConnectionStatus(blind.id, false);
  } finally {
    clearTimeout(verificationTimer);
    setConnecting(blind.id, false);
    if (connectBtn) connectBtn.disabled = false;
  }
}

async function handleCommand(blind, motionCommandFn, tuissCommandFn = motionCommandFn) {
  const state = getState(blind.id);
  const deviceId = state.deviceId;
  if (!state.verified || !state.controlReady || !deviceId || (!state.device && !ble.isConnected(deviceId))) {
    log(`${blind.name} is not paired and protocol-verified; command not sent`);
    return;
  }
  try {
    if (!ble.isConnected(deviceId)) {
      setConnecting(blind.id, true);
      try {
        const conn = await ble.connect(state.device);
        if (blind.protocol && blind.protocol !== conn.protocol) {
          throw new Error(`Protocol changed from ${blind.protocol} to ${conn.protocol}; refusing control`);
        }
        updateConnectionStatus(blind.id, true);
        log(`Reconnected to ${blind.name}`);
      } finally {
        setConnecting(blind.id, false);
      }
    }
    const protocolType = ble.getProtocol(deviceId) || blind.protocol;
    const commandFn = protocolType === 'tuiss' ? tuissCommandFn : motionCommandFn;
    const cmd = commandFn();
    await ble.sendCommand(deviceId, cmd);
    const bytes = [...cmd].map(byte => byte.toString(16).padStart(2, '0')).join(' ');
    log(`Sent ${protocolType || 'unknown protocol'} command to ${blind.name}: ${bytes}`);
    if (protocolType === 'tuiss') {
      setTimeout(() => {
        if (ble.isConnected(deviceId)) {
          ble.queryPosition(deviceId).catch(err =>
            log(`Position query failed for ${blind.name}: ${err.message}`)
          );
        } else {
          log(`${blind.name} disconnected before position could be checked`);
        }
      }, 1200);
    }
  } catch (err) {
    log(`Command failed: ${err.message}`);
  }
}

function createBlindCard(blind) {
  const card = document.createElement('div');
  card.className = 'blind-card';
  card.dataset.blindId = blind.id;
  card.id = `blind-${blind.id}`;

  const state = getState(blind.id);

  card.innerHTML = `
    <div class="blind-header">
      <div class="blind-name-row">
        <h3 class="blind-name"></h3>
        <span class="blind-reference"></span>
        <span class="battery-info">${state.battery === null ? 'Battery unavailable' : `Battery ${state.battery}%`}</span>
      </div>
      <div class="blind-status">
        <span class="status-dot disconnected"></span>
        <span class="status-text">Disconnected</span>
      </div>
    </div>
    <div class="connection-actions">
      <button class="btn btn-connect">${blind.deviceId ? 'Reconnect' : 'Connect'}</button>
      <button class="btn btn-pair">Pair / Change Device</button>
    </div>
    <div class="blind-controls" style="display:none">
      <div class="position-row">
        <input type="range" min="0" max="100" value="${state.position ?? 0}" class="position-slider">
        <span class="position-label">${state.position ?? 0}%</span>
      </div>
      <div class="button-row">
        <button class="btn btn-action btn-open">Open</button>
        <button class="btn btn-action btn-stop">Stop</button>
        <button class="btn btn-action btn-close">Close</button>
      </div>
    </div>
  `;

  card.querySelector('.blind-name').textContent = blind.name;
  card.querySelector('.blind-reference').textContent = `MAC reference: ${blind.referenceMac}`;

  // Wire events
  const connectButton = card.querySelector('.btn-connect');
  connectButton.disabled = false;
  connectButton.addEventListener('click', () => {
    try {
      const deviceRequest = ble.scanForBlinds();
      handleConnect(blind, deviceRequest);
    } catch (err) {
      window.alert(`Bluetooth pairing failed: ${err.message}`);
    }
  });
  const pairButton = card.querySelector('.btn-pair');
  pairButton.disabled = false;
  pairButton.addEventListener('click', () => {
    try {
      const deviceRequest = ble.scanForBlinds();
      handleConnect(blind, deviceRequest);
    } catch (err) {
      window.alert(`Bluetooth pairing failed: ${err.message}`);
    }
  });

  card.querySelector('.btn-open').addEventListener('click', () =>
    handleCommand(blind, protocol.buildOpenCmd, protocol.buildTuissOpenCmd));

  card.querySelector('.btn-stop').addEventListener('click', () =>
    handleCommand(blind, protocol.buildStopCmd, protocol.buildTuissStopCmd));

  card.querySelector('.btn-close').addEventListener('click', () =>
    handleCommand(blind, protocol.buildCloseCmd, protocol.buildTuissCloseCmd));

  // Position slider with debounce
  let sliderTimeout;
  const slider = card.querySelector('.position-slider');
  const label = card.querySelector('.position-label');

  slider.addEventListener('input', () => {
    label.textContent = `${slider.value}%`;
  });

  slider.addEventListener('change', () => {
    clearTimeout(sliderTimeout);
    sliderTimeout = setTimeout(() => {
      const pct = parseInt(slider.value);
      handleCommand(
        blind,
        () => protocol.buildPositionCmd(pct),
        () => protocol.buildTuissPositionCmd(pct)
      );
    }, 300);
  });

  return card;
}

export function renderBlinds() {
  const blinds = storage.getBlinds();
  blindsList.innerHTML = '';

  for (const blind of blinds) {
    blindsList.appendChild(createBlindCard(blind));
    const state = getState(blind.id);
    if (blind.deviceId && state.deviceId === blind.deviceId) {
      updateConnectionStatus(blind.id, state.connected);
      updatePosition(blind.id, state.position);
      if (state.battery !== null) updateBattery(blind.id, state.battery, state.charging);
    }
  }
  updateBulkControls();
}

async function handleBulkCommand(commandFn, tuissCommandFn, action) {
  const blinds = storage.getBlinds();
  if (!blinds.every(blind => {
    const state = getState(blind.id);
    return state.verified && state.controlReady && state.deviceId && state.device;
  })) {
    log(`${action} ALL requires both blinds to be connected and verified`);
    return;
  }

  for (const blind of blinds) {
    await handleCommand(blind, commandFn, tuissCommandFn);
  }
}

export function wireBulkControls() {
  bulkOpenButton.addEventListener('click', () => handleBulkCommand(
    protocol.buildOpenCmd, protocol.buildTuissOpenCmd, 'OPEN'
  ));
  bulkCloseButton.addEventListener('click', () => handleBulkCommand(
    protocol.buildCloseCmd, protocol.buildTuissCloseCmd, 'CLOSE'
  ));
}

function resetBlindState(id) {
  blindState.set(id, defaultState());
}

export function showSettings() {
  settingsPanel.style.display = settingsPanel.style.display === 'none' ? '' : 'none';
  renderSettings();
}

function renderSettings() {
  const list = settingsPanel.querySelector('.settings-list');
  const blinds = storage.getBlinds();
  list.innerHTML = '';

  for (const blind of blinds) {
    const item = document.createElement('div');
    item.className = 'settings-item';
    item.innerHTML = `
      <span class="settings-name"></span>
      <div class="settings-actions">
        <button class="btn btn-small btn-rename">Rename</button>
        <button class="btn btn-small btn-forget">Unpair</button>
      </div>
    `;
    item.querySelector('.settings-name').textContent = `${blind.name} (${blind.referenceMac})`;

    item.querySelector('.btn-rename').addEventListener('click', () => {
      const newName = prompt('New name:', blind.name);
      if (newName?.trim()) {
        storage.saveBlind({ ...blind, name: newName.trim() });
        renderBlinds();
        renderSettings();
      }
    });

    item.querySelector('.btn-forget').addEventListener('click', () => {
      if (confirm(`Forget the saved device for "${blind.name}"?`)) {
        const unsubscribe = notificationUnsubscribers.get(blind.referenceMac);
        if (unsubscribe) unsubscribe();
        notificationUnsubscribers.delete(blind.referenceMac);
        if (blind.deviceId) ble.disconnect(blind.deviceId);
        storage.unpairBlind(blind.referenceMac);
        resetBlindState(blind.id);
        renderBlinds();
        renderSettings();
      }
    });

    list.appendChild(item);
  }
}

export function toggleDebug() {
  debugLog.style.display = debugLog.style.display === 'none' ? '' : 'none';
}
