const BLINDS_KEY = 'smart-blinds-devices';

export const BLIND_REFERENCES = [
  { mac: 'EA:44:F2:45:58:EA', name: 'Roman Blind 1' },
  { mac: 'D6:6E:52:0C:8A:40', name: 'Roman Blind 2' },
];

function readSaved() {
  try {
    const saved = JSON.parse(localStorage.getItem(BLINDS_KEY)) || [];
    return Array.isArray(saved) ? saved.filter(blind => blind && typeof blind === 'object') : [];
  } catch {
    return [];
  }
}

function persist(blinds) {
  const knownReferences = new Set(BLIND_REFERENCES.map(reference => reference.mac));
  const legacy = readSaved().filter(blind =>
    !knownReferences.has(blind.referenceMac)
  );
  localStorage.setItem(BLINDS_KEY, JSON.stringify([...blinds, ...legacy]));
}

/**
 * Get all saved blinds.
 * @returns {Array<{id: string, name: string, referenceMac: string, deviceId: string|null, protocol: string|null}>}
 */
export function getBlinds() {
  const saved = readSaved();

  const blinds = BLIND_REFERENCES.map((reference, index) => {
    const existing = saved.find(blind => blind.referenceMac === reference.mac);
    return existing || {
      id: `tuiss-blind-${index + 1}`,
      name: reference.name,
      referenceMac: reference.mac,
      deviceId: null,
      protocol: null,
    };
  });
  persist(blinds);
  return blinds;
}
/**
 * Save a known blind slot.
 */
export function saveBlind(blind) {
  const blinds = getBlinds();
  const idx = blinds.findIndex(b => b.referenceMac === blind.referenceMac);
  if (idx < 0) throw new Error('Unknown blind reference');
  blinds[idx] = { ...blinds[idx], ...blind };
  persist(blinds);
}

/**
 * Forget the BLE pairing while keeping the configured blind reference.
 */
export function unpairBlind(referenceMac) {
  const blind = getBlinds().find(item => item.referenceMac === referenceMac);
  if (!blind) return;
  saveBlind({ ...blind, deviceId: null, protocol: null });
}
