import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Database } from '../db.js';

const endpoint = '/api/items/discovery/guide';
it.each([
  'players=0', 'players=4.5', 'players=100', 'players=6+', 'players=7%2B',
  'players=2&minutes=banana', 'players=2&complexity=99', 'players=2&style=unknown',
  'players=2&mood=unknown', 'players=2&age=0', 'players=2&reading=6', 'players=2&budget=-1', 'players=2&interaction=unknown'
])('rejects unsupported questionnaire answers %s', async answers => {
  const query = vi.fn<Database['query']>();
  const response = await request(createApp({ database: { query } })).get(endpoint + '?' + answers);
  expect(response.status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});

it('honors group size, maximum duration, learning difficulty, and the canonical interaction mechanic', async () => {
  const rows = [{ id: 3, canonical_name: 'Hanabi', short_description: 'Armen un espectáculo en equipo.' }];
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows });
  const response = await request(createApp({ database: { query } })).get(endpoint + '?players=4&minutes=45&complexity=light&style=cooperative');
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual(rows);
  const [sql, params] = query.mock.calls[0];
  expect(sql).toContain('i.max_minutes <= $2');
  expect(sql).toContain('i.min_players between 1 and (case when $13::boolean then i.max_players else $1 end)');
  expect(sql).toContain('i.max_players >= $1');
  expect(sql).toContain('limit 3');
  expect(sql).toMatch(/limit 3[\s\S]+card_details\.short_description[\s\S]+left join public\.items card_details on card_details\.id = i\.id/);
  expect(sql).toContain('i.is_expansion');
  expect(params).toEqual([4, 45, 0, 2, ['Cooperative Game'], null, null, null, [], [], [], false, false]);
});

it('applies explicit age, reading and public MXN price limits and ranks positive mood and interaction evidence', async () => {
  const rows = [{ id: 10, canonical_name: 'Juego', matched_style: 'Bonos de fin de partida', matched_mood: 'Rompecabezas',
    matched_interaction: 'Selección abierta', min_age: 8, language_dependence: 2, minimum_price_mxn: '450.00' }];
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows });
  const response = await request(createApp({ database: { query } })).get(
    `${endpoint}?players=3&style=competitive&mood=calm&age=8&reading=little&budget=500&interaction=indirect`
  );
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual(rows);
  const [sql, params] = query.mock.calls[0];
  expect(params?.slice(0, 4)).toEqual([3, null, null, null]);
  expect(params?.[4]).toEqual(expect.arrayContaining(['Race', 'End Game Bonuses']));
  expect(params?.slice(5)).toEqual([8, 2, 500, ['Puzzle'], ['Pattern Building', 'Tile Placement'], ['Worker Placement', 'Open Drafting'], true, false]);
  expect(sql).toContain('i.min_age between 1 and $6');
  expect(sql).toContain('language.language_dependence between 1 and $7');
  expect(sql).toContain('si.price > 0 and si.price <= $8');
  expect(sql).toContain('si.item_id = any((select array_agg(id) from eligible)::bigint[])');
  expect(sql).toContain("upper(btrim(si.currency)) = 'MXN'");
  expect(sql).toContain("si.listing_status = 'LISTED'");
  expect(sql).toContain('si.store_active = true');
  expect(sql).toContain('s.active = true');
  expect(sql).toContain('store_item_additional_items');
  expect(sql).toContain('matched_interaction');
  expect(sql).toContain('matched_mood');
});

it.each([
  ['players=1', [1, null, null, null, [], null, null, null, [], [], [], false, false]],
  ['players=3&style=negotiation&mood=any&age=any&reading=any&budget=any&interaction=any',
    [3, null, null, null, ['Negotiation'], null, null, null, [], [], [], false, false]]
])('keeps legacy or skipped answers valid for %s', async (answers, params) => {
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [] });
  const response = await request(createApp({ database: { query } })).get(`${endpoint}?${answers}`);
  expect(response.status).toBe(200);
  expect(query.mock.calls[0][1]).toEqual(params);
});

it.each([['6%2B', 6, true], ['6', 6, false], ['8', 8, false], ['99', 99, false]])(
  'uses a bound range flag for players=%s without reinterpreting exact legacy counts', async (players, minimum, largeGroup) => {
    const rows = largeGroup || minimum === 8 ? [{ id: 7, canonical_name: 'Juego para grupos', min_players: 7, max_players: 10 }] : [];
    const query = vi.fn<Database['query']>().mockResolvedValue({ rows });
    const response = await request(createApp({ database: { query } })).get(`${endpoint}?players=${players}`);
    expect(response.status).toBe(200);
    expect(response.body.data).toEqual(rows);
    const [, params] = query.mock.calls[0];
    expect(params?.[0]).toBe(minimum);
    expect(params?.[12]).toBe(largeGroup);
  }
);
