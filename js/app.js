import { renderBlinds, showSettings, toggleDebug, wireBulkControls, log } from './ui.js';

// Detect the BLE environment
function detectEnvironment() {
  const ua = navigator.userAgent;
  const isIOS = /iPad|iPhone|iPod/.test(ua) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const isStandalone = window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
  const hasBluetooth = !!navigator.bluetooth;

  let env;
  if (hasBluetooth && !isIOS) {
    env = 'chrome'; // Chrome/Edge/Brave on desktop or Android
  } else if (hasBluetooth && isIOS) {
    env = 'ios-ble'; // Bluefy or iOSWebBLE providing Web Bluetooth
  } else if (isIOS) {
    env = 'ios-no-ble'; // Safari or standalone PWA without BLE extension
  } else {
    env = 'unsupported'; // Firefox or other browser without Web Bluetooth
  }

  return { env, isIOS, isStandalone, hasBluetooth };
}

function showSetupGuide(envInfo) {
  const { env, isIOS, isStandalone } = envInfo;
  const guide = document.getElementById('setup-guide');
  const banner = document.getElementById('ble-unsupported');

  if (env === 'chrome') {
    // All good, BLE works natively
    return;
  }

  if (env === 'ios-ble') {
    // BLE is available on iOS — user is in Bluefy or WebBLE
    log('BLE available on iOS (Bluefy or WebBLE)');
    return;
  }

  if (env === 'ios-no-ble') {
    // iOS without BLE — show setup guide
    guide.style.display = '';
    return;
  }

  // Unsupported browser (Firefox, etc.)
  if (!window.isSecureContext) {
    banner.innerHTML = 'Web Bluetooth requires HTTPS. Open the GitHub Pages URL instead of a local or HTTP address.';
  } else if (!navigator.bluetooth) {
    banner.innerHTML = 'Chrome cannot access Web Bluetooth here. Enable Android Bluetooth and Chrome location services, then reload. If Chrome still blocks it, update Chrome.';
  } else {
    banner.innerHTML = 'Web Bluetooth is not supported in this browser. Use <strong>Chrome</strong> on desktop/Android.';
  }
  banner.style.display = '';
}

function init() {
  const envInfo = detectEnvironment();

  log(`Environment: ${envInfo.env}, standalone: ${envInfo.isStandalone}, BLE: ${envInfo.hasBluetooth}`);

  showSetupGuide(envInfo);

  // Wire up header buttons
  document.getElementById('btn-settings').addEventListener('click', showSettings);
  document.getElementById('btn-debug').addEventListener('click', toggleDebug);
  wireBulkControls();

  // Dismiss setup guide
  document.getElementById('btn-dismiss-guide')?.addEventListener('click', () => {
    localStorage.setItem('smart-blinds-onboarded', 'true');
    document.getElementById('setup-guide').style.display = 'none';
  });

  // Dismiss onboarding if already seen
  if (localStorage.getItem('smart-blinds-onboarded')) {
    document.getElementById('setup-guide').style.display = 'none';
  }

  // Render saved blinds
  renderBlinds();
}

// Register service worker
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    window.location.reload();
  }, { once: true });
  navigator.serviceWorker.register('./sw.js').catch(err => {
    console.error('[SW] Registration failed:', err);
  });
}

init();
