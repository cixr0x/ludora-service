import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import type { Database } from '../db.js';

const fixture = readFileSync(new URL('./fixtures/itemOffers.sql', import.meta.url), 'utf8');
const normalizeSql = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const fixtureJoin = (name: string) => {
  const join = fixture.split(`-- BEGIN ${name} JOIN`)[1]?.split(`-- END ${name} JOIN`)[0];
  if (!join) throw new Error(`Missing ${name} offer parity fixture join`);
  return normalizeSql(join);
};

describe('item-detail offer lookup', () => {
  it('returns a single fallback link for multi-list stores without changing product or affiliate links', async () => {
    const calls: string[] = [];
    const database: Database = { query: async (sql) => { calls.push(normalizeSql(sql)); return { rows: [{ id: 3 }] }; } };
    const app = createApp({ database });
    await request(app).get('/api/items/3/stores').expect(200);
    await request(app).get('/api/items/3').expect(200);
    for (const sql of calls) {
      expect(sql).toContain("case when lower(btrim(s.platform)) = 'ml_affiliate' then btrim(split_part(s.website_url, ',', 1)) else s.website_url end");
      expect(sql).toContain('si.affiliate_link');
      expect(sql).toContain('si.source_listing_url');
    }
  });

  it('uses the parity fixture candidate lookup for primary and bundle offers', async () => {
    const calls: Array<{ sql: string; params?: unknown[] }> = [];
    const database: Database = { query: async (sql, params) => {
      calls.push({ sql, params });
      return { rows: [{ id: 3, offers: [] }] };
    } };

    const response = await request(createApp({ database })).get('/api/items/3');

    expect(response.status).toBe(200);
    expect(response.body.data).toMatchObject({ id: 3, offers: [] });
    expect(calls).toHaveLength(1);
    expect(calls[0].params).toEqual([3]);
    expect(normalizeSql(calls[0].sql)).toContain(fixtureJoin('OPTIMIZED'));
    expect(normalizeSql(calls[0].sql)).not.toContain(fixtureJoin('ORIGINAL'));
    expect(normalizeSql(calls[0].sql)).toContain('and s.active = true');
  });
});
