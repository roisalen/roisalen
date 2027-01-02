/**
 * @jest-environment node
 */
const request = require('supertest');
const app = require('../../server');
const { resetDatabase } = require('../helpers/mongo');

const org = { 'X-organisation': 'it-stats' };

beforeAll(resetDatabase);

describe('statistics', () => {
  test('rejects unknown group-by field names', async () => {
    await request(app).get('/statistics/notARealField').set(org).expect(400);
    await request(app).get('/statistics/name;injected').set(org).expect(400);
  });

  test('allows name, group and sex fields', async () => {
    for (const field of ['name', 'group', 'sex']) {
      const res = await request(app).get(`/statistics/${field}`).set(org);
      expect(res.status).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
    }
  });
});