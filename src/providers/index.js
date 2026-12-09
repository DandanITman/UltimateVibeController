// Provider registry: Claude Code, OpenAI Codex Desktop, and Google Antigravity App.
const claude = require('./claude');
const codex = require('./codex');
const antigravity = require('./antigravity');

const providers = new Map([
  ['claude', claude],
  ['codex', codex],
  ['antigravity', antigravity],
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
