'use strict';

/**
 * OMEGA_MODEL_REPAIR stays off unless set. The pick path does not load it.
 * b = 0 is Pinnacle. A positive b is the shipped logit blend.
 */

const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { modelRepairEnabled, anchorResidual } = require('./netlify/functions/lib/omega-v2/model_repair');
const { blendProb } = require('./netlify/functions/lib/omega-v2/blend');

const saved = process.env.OMEGA_MODEL_REPAIR;
delete process.env.OMEGA_MODEL_REPAIR;
assert.strictEqual(modelRepairEnabled(), false);
assert.strictEqual(modelRepairEnabled({}), false);
assert.strictEqual(modelRepairEnabled({ OMEGA_MODEL_REPAIR: '' }), false);
assert.strictEqual(modelRepairEnabled({ OMEGA_MODEL_REPAIR: 'off' }), false);
assert.strictEqual(modelRepairEnabled({ OMEGA_MODEL_REPAIR: 'on' }), true);
if (saved == null) delete process.env.OMEGA_MODEL_REPAIR;
else process.env.OMEGA_MODEL_REPAIR = saved;

const pin = 0.49522228695834114;
const model = 0.5639907796693502;
assert.strictEqual(anchorResidual(pin, model, 0), blendProb(pin, model, 0));
assert.ok(Math.abs(anchorResidual(pin, model, 0) - pin) < 1e-12);
const moved = anchorResidual(pin, model, 0.35);
const viaBlend = blendProb(pin, model, 0.35);
assert.ok(Math.abs(moved - viaBlend) < 1e-12);
assert.ok(moved > pin && moved < model);

const root = __dirname;
for (const file of ['netlify/functions/lib/omega-v2/select.js', 'netlify/functions/lib/omega-v2/pipeline.js']) {
  const text = fs.readFileSync(path.join(root, file), 'utf8');
  assert.ok(!text.includes('model_repair'), `${file} must not load model_repair`);
  assert.ok(!text.includes('OMEGA_MODEL_REPAIR'), `${file} must not read OMEGA_MODEL_REPAIR`);
}

console.log('model repair flag off, pick path does not consult it');
