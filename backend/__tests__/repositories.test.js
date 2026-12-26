// backend/__tests__/repositories.test.js
//
// T2.1: the user repository is a thin pass-through over the unchanged JSON user store.
//
// a) pass-through: every userRepository method returns what the store returns.
// b) static check of backend/server.js: no direct store imports.
//
// Stores write only to the per-file temp DATA_DIR set up by __tests__/setup/testEnv.js.
// Passwords are read from process.env and never printed. Test users use
// obviously-invented identifiers.

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { server } = require('../server');
const userStore = require('../utils/userStore');
const userRepository = require('../repositories/userRepository');

afterAll((done) => {
  if (server && server.listening) {
    server.close(done);
  } else {
    done();
  }
});

describe('a) pass-through: repository results equal the store results', () => {
  describe('userRepository', () => {
    const adminEmail = process.env.SEED_ADMIN_EMAIL;
    const adminPassword = process.env.SEED_ADMIN_PASSWORD;

    test('findByEmail returns the seeded admin, equal to the store result', () => {
      const user = userRepository.findByEmail(adminEmail);
      expect(user).not.toBeNull();
      expect(user).toEqual(userStore.findByEmail(adminEmail));
      expect(user.role).toBe('admin');
    });

    test('findByEmail returns null for an unknown email, as the store does', () => {
      expect(userRepository.findByEmail('nobody-t21@roadsense.test')).toBeNull();
      expect(userRepository.findByEmail('nobody-t21@roadsense.test')).toEqual(
        userStore.findByEmail('nobody-t21@roadsense.test')
      );
    });

    test('findById returns the same user as the store', () => {
      const byEmail = userStore.findByEmail(adminEmail);
      expect(userRepository.findById(byEmail.id)).toEqual(userStore.findById(byEmail.id));
      expect(userRepository.findById(byEmail.id)).toEqual(byEmail);
    });

    test('validatePassword accepts the seeded password and rejects a wrong one, as the store does', () => {
      const user = userStore.findByEmail(adminEmail);
      expect(userRepository.validatePassword(adminPassword, user.passwordHash)).toBe(true);
      expect(userRepository.validatePassword(adminPassword, user.passwordHash)).toBe(
        userStore.validatePassword(adminPassword, user.passwordHash)
      );
      const wrong = `${adminPassword}-wrong`;
      expect(userRepository.validatePassword(wrong, user.passwordHash)).toBe(false);
      expect(userRepository.validatePassword(wrong, user.passwordHash)).toBe(
        userStore.validatePassword(wrong, user.passwordHash)
      );
    });

    test('createUser returns a user without passwordHash, and the user is then in the store', () => {
      const email = `t21-${Date.now()}-${Math.floor(Math.random() * 1e6)}@roadsense.test`;
      // Random password generated at runtime for an invented account (AGENTS.md §7: no
      // credentials in source). Never printed.
      const generatedPassword = crypto.randomBytes(18).toString('base64url');
      const created = userRepository.createUser({
        email,
        password: generatedPassword,
        name: 'T21 Test User'
      });
      expect(created).toBeTruthy();
      expect(created).not.toHaveProperty('passwordHash');
      expect(created.email).toBe(email);
      expect(created.role).toBe('operator');
      expect(userStore.findByEmail(email)).toEqual(expect.objectContaining({ id: created.id }));
      expect(userStore.findByEmail(email)).toHaveProperty('passwordHash');
    });
  });
});

describe('b) static check of backend/server.js', () => {
  const serverSource = fs.readFileSync(path.resolve(__dirname, '..', 'server.js'), 'utf8');
  const lines = serverSource.split(/\r?\n/);

  test('server.js does not require the incident or user store modules directly', () => {
    expect(serverSource).not.toMatch(/require\(\s*['"]\.\/utils\/incidentStore['"]\s*\)/);
    expect(serverSource).not.toMatch(/require\(\s*['"]\.\/utils\/userStore['"]\s*\)/);
  });

  test('server.js uses no incidentStore or userStore identifier other than incidentStoreExists', () => {
    const offending = lines.filter((line) => /incidentStore|userStore/.test(line) && !/incidentStoreExists/.test(line));
    expect(offending).toEqual([]);
  });

  test('server.js no longer references the retired incident or notification modules', () => {
    expect(serverSource).not.toMatch(/incidentRepository|notificationService|notificationRepository/);
  });
});
