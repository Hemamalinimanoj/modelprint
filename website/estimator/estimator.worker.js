// estimator.worker.js — runs the estimate off the main thread.
// Create with: new Worker(new URL('./estimator.worker.js', import.meta.url), { type: 'module' })
import { parseSTL, parseOBJ, estimatePrint, planQuantity } from './printTimeEstimator.js';
import { read3MF } from './read3mf.js';

const cache = new Map();                 // file key -> { tris, sliced } (one entry per uploaded file)

self.onmessage = ({ data }) => {
  const { id, file, key, settings, calibration, drop } = data;
  if (drop) { cache.delete(drop); return; }   // a file was removed from the quote
  try {
    // 1) parse once per file (key = id + name + size); settings changes reuse the parsed mesh
    if (file && !cache.has(file.key)) {
      const u8 = new Uint8Array(file.buffer), name = file.name.toLowerCase();
      const c = { tris: null, sliced: null };
      if (name.endsWith('.3mf')) Object.assign(c, read3MF(u8));
      else if (name.endsWith('.obj')) c.tris = parseOBJ(new TextDecoder().decode(u8));
      else c.tris = parseSTL(u8);
      if (!c.tris && !c.sliced) throw new Error('No printable mesh found in file');
      cache.set(file.key, c);
    }
    const c = cache.get(file ? file.key : key);
    if (!c) throw new Error('File not loaded. Please upload it again.');
    const qty = Math.max(1, settings.quantity | 0);

    // 2) a Bambu-sliced 3MF carries the slicer's own prediction: use it as-is (per plate, scaled by quantity)
    if (c.sliced && settings.preferSlicedTime !== false) {
      self.postMessage({ id, ok: true, result: {
        source: 'slicer', confidence: 'exact', seconds: c.sliced.seconds * qty,
        gramsEach: c.sliced.grams, plates: qty, perPlate: 1 } });
      return;
    }

    // 3) otherwise estimate from geometry
    if (!c.tris) throw new Error('This file has no model geometry we can measure. Please upload an STL, OBJ or STEP file, or request a review.');
    const opts = { printer: settings.printer, quality: settings.quality, material: settings.material,
                   infill: settings.infill, calibration };
    const single = estimatePrint(c.tris, opts);     // throws 'Model larger than build volume' when oversize
    const plan = qty > 1 ? planQuantity(c.tris, qty, opts)
      : { seconds: single.seconds, secondsPlain: single.secondsPlain, secondsSupport: single.secondsSupport,
          gramsEach: single.grams, gramsPlain: single.gramsPlain, gramsSupport: single.gramsSupport, plates: 1, perPlate: 1 };
    self.postMessage({ id, ok: true, result: {
      source: 'estimate', confidence: single.confidence === 'low' ? 'low' : 'estimate', seconds: plan.seconds, gramsEach: plan.gramsEach,
      secondsPlain: plan.secondsPlain, secondsSupport: plan.secondsSupport, gramsPlain: plan.gramsPlain, gramsSupport: plan.gramsSupport,
      plates: plan.plates, perPlate: plan.perPlate, single: { seconds: single.seconds, breakdown: single.breakdown,
      layers: single.layers, size: single.size, warnings: single.warnings, filamentMeters: single.filamentMeters,
      meshVolumeCm3: single.meshVolumeCm3, triangles: c.tris ? c.tris.length / 9 : 0 } } });
  } catch (e) {
    self.postMessage({ id, ok: false, error: String(e.message || e) });
  }
};
