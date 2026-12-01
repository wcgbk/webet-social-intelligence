'use strict';

/**
 * Market-anchored residual. Not on the live card.
 * OMEGA_MODEL_REPAIR is default off. Unset, blank, off, 0, and false
 * stay off. The pick path does not require this module.
 * logit(p) = logit(pPin) + b * (logit(pModel) - logit(pPin)).
 * b = 0 returns pPin. blend.js is the same map for b in (0, 1].
 */

const { blendProb, logit, logistic } = require('./blend');

const FLAG = 'OMEGA_MODEL_REPAIR';

function modelRepairEnabled(env) {
  const source = env == null ? process.env : env;
  const raw = source[FLAG];
  if (raw == null || String(raw).trim() === '') return false;
  const text = String(raw).trim().toLowerCase();
  if (text === 'off' || text === '0' || text === 'false' || text === 'no') return false;
  return text === 'on' || text === '1' || text === 'true' || text === 'yes';
}

/**
 * b <= 0 stays on Pinnacle. A positive b uses the shipped logit blend.
 * Nothing here runs unless a caller checks modelRepairEnabled first.
 */
function anchorResidual(pPin, pModel, b, env) {
  const w = Number(b);
  if (!(w > 0)) return blendProb(pPin, pModel, 0, env);
  const shifted = logistic(logit(pPin) + (w * (logit(pModel) - logit(pPin))));
  return shifted == null ? null : blendProb(shifted, shifted, 0, env);
}

module.exports = {
  FLAG,
  modelRepairEnabled,
  anchorResidual,
};
