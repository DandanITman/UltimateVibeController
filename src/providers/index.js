// Provider registry.
const claude = require('./claude');

const providers = new Map([
  ['claude', claude],
]);

function register(p) {
  providers.set(p.id, p);
}

function getProvider(id) {
  return providers.get(id) || claude;
}

function listProviders() {
  return [...providers.values()];
}

function matchProvider(fg) {
  for (const p of providers.values()) {
    if (p.matchesWindow(fg)) return p.id;
  }
  return null;
}

module.exports = { register, getProvider, listProviders, matchProvider };
