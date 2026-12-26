// backend/repositories/userRepository.js
//
// T2.1 (ADR-4): thin pass-through over the JSON user store (utils/userStore.js).
// No behaviour change. Each wrapper forwards its arguments unchanged and returns exactly
// what the store returns. SQLite comes in T2.2.

const store = require('../utils/userStore');

module.exports = {
  findByEmail: (...args) => store.findByEmail(...args),
  findById: (...args) => store.findById(...args),
  createUser: (...args) => store.createUser(...args),
  validatePassword: (...args) => store.validatePassword(...args)
};
