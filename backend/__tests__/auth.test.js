// backend/__tests__/auth.test.js
//
// Tests for JWT Authentication & Role-Based Access Control (RBAC).

const request = require('supertest');
const { app, server } = require('../server');
const userStore = require('../utils/userStore');
const { generateToken, verifyToken } = require('../utils/auth');

describe('Authentication & Role-Based Access Control (RBAC)', () => {
  let adminToken;
  let operatorToken;

  beforeAll(async () => {
    // Obtain valid tokens for seeded admin and operator users
    const adminRes = await request(app)
      .post('/api/auth/login')
      .send({ email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });
    adminToken = adminRes.body.token;

    const opRes = await request(app)
      .post('/api/auth/login')
      .send({ email: process.env.SEED_OPERATOR_EMAIL, password: process.env.SEED_OPERATOR_PASSWORD });
    operatorToken = opRes.body.token;
  });

  afterAll((done) => {
    if (server && server.listening) {
      server.close(done);
    } else {
      done();
    }
  });

  describe('JWT Token Helpers', () => {
    test('generateToken produces verifiable JWT with correct user payload', () => {
      const user = { id: 'TEST-1', email: 'test@traffic.ai', name: 'Tester', role: 'operator' };
      const token = generateToken(user);
      expect(typeof token).toBe('string');

      const decoded = verifyToken(token);
      expect(decoded.id).toBe('TEST-1');
      expect(decoded.email).toBe('test@traffic.ai');
      expect(decoded.role).toBe('operator');
    });

    test('verifyToken returns null for forged or malformed tokens', () => {
      expect(verifyToken('invalid.token.here')).toBeNull();
      expect(verifyToken('')).toBeNull();
    });
  });

  describe('POST /api/auth/login', () => {
    test('authenticates admin with valid credentials and returns admin role', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: process.env.SEED_ADMIN_EMAIL, password: process.env.SEED_ADMIN_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.user.role).toBe('admin');
      expect(res.body.user).not.toHaveProperty('passwordHash');
      expect(typeof res.body.token).toBe('string');
    });

    test('authenticates operator with valid credentials and returns operator role', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: process.env.SEED_OPERATOR_EMAIL, password: process.env.SEED_OPERATOR_PASSWORD });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.user.role).toBe('operator');
      expect(res.body.user.email).toBe(process.env.SEED_OPERATOR_EMAIL);
    });

    test('rejects incorrect password with 401 Unauthorized', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: process.env.SEED_ADMIN_EMAIL, password: 'WrongPassword' });

      expect(res.status).toBe(401);
      expect(res.body.error).toBe('Unauthorized');
    });

    test('rejects non-existent email with 401 Unauthorized', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({ email: 'unknown@traffic.ai', password: 'SomePassword' });

      expect(res.status).toBe(401);
    });

    test('rejects missing credentials with 400 Bad Request', async () => {
      const res = await request(app)
        .post('/api/auth/login')
        .send({});

      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/auth/register', () => {
    test('self-registration has been removed (404) and creates no user', async () => {
      const email = `removed_register_${Date.now()}@traffic.ai`;
      const res = await request(app)
        .post('/api/auth/register')
        .send({ email, password: 'Password@123', name: 'Removed Route Check' });

      expect(res.status).toBe(404);
      expect(userStore.findByEmail(email)).toBeNull();
    });
  });

  describe('GET /api/auth/me', () => {
    test('returns 401 when no token is provided', async () => {
      const res = await request(app).get('/api/auth/me');
      expect(res.status).toBe(401);
    });

    test('returns user profile when valid token is provided', async () => {
      const res = await request(app)
        .get('/api/auth/me')
        .set('Authorization', `Bearer ${adminToken}`);

      expect(res.status).toBe(200);
      expect(res.body.user.email).toBe(process.env.SEED_ADMIN_EMAIL);
      expect(res.body.user.role).toBe('admin');
    });
  });

  describe('RBAC Route Protection', () => {
    describe('DELETE /api/analyses/:id (admin only)', () => {
      test('blocks unauthenticated request with 401 Unauthorized', async () => {
        const res = await request(app).delete('/api/analyses/auth-test-no-such-job');
        expect(res.status).toBe(401);
      });

      test('blocks operator user with 403 Forbidden', async () => {
        const res = await request(app)
          .delete('/api/analyses/auth-test-no-such-job')
          .set('Authorization', `Bearer ${operatorToken}`);

        expect(res.status).toBe(403);
        expect(res.body.error).toBe('Forbidden');
      });

      test('lets an admin through the role check (404 for an unknown job, nothing deleted)', async () => {
        const res = await request(app)
          .delete('/api/analyses/auth-test-no-such-job')
          .set('Authorization', `Bearer ${adminToken}`);

        expect(res.status).toBe(404);
      });
    });
  });
});
