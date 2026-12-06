import request from 'supertest';
import { expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import type { Database } from '../db.js';
import { distinctContributions } from './discovery.js';

const endpoint = '/api/items/discovery';

it('returns up to ten approved base-game cards in BGG ownership order', async () => {
  const rows = [{ id: 7, canonical_name: 'Azul', canonical_name_es: 'Azul', image_url: null, image_url_es: null }];
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows });
  const response = await request(createApp({ database: { query } })).get(endpoint + '/popular');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ data: rows });
  expect(query).toHaveBeenCalledTimes(1);
  const [sql] = query.mock.calls[0];
  expect(sql).toMatch(/select\s+i\.id,\s+i\.canonical_name,\s+i\.canonical_name_es,\s+i\.image_url,\s+i\.image_url_es\s+from active_item i/);
  expect(sql).toMatch(/join public\.items (\w+) on \1\.id = i\.id/);
  expect(sql).toContain('i.has_approved_listing = true');
  expect(sql).toContain('i.is_expansion = false');
  expect(sql).toContain("i.item_type = 'base_game'");
  expect(sql).toContain('i.parent_item_id is null');
  expect(sql).toMatch(/(\w+)\.owned > 0\s+order by \1\.owned desc, i\.id asc\s+limit 10/);
});

it('reserves one mechanic per credited seed before adding up to three different explanations each', () => {
  const mechanics = ['Compra diferida', 'Trabajadores', 'Construcción de mazos', 'Cartas', 'Recursos', 'Acciones']
    .map((name, index) => ({ id: index + 1, kind: 'mechanic', name }));
  const [buy, workers, deck, cards, resources, actions] = mechanics;
  const sources = [
    { seed_id: 7, traits: [buy, workers, deck, cards, actions] },
    { seed_id: 8, traits: [workers, resources, actions] },
    { seed_id: 9, traits: [workers] },
  ];
  expect(distinctContributions(sources)).toEqual([
    { seed_id: 7, traits: [buy, deck, cards] },
    { seed_id: 8, traits: [resources, actions] },
    { seed_id: 9, traits: [workers] },
  ]);
});

it.each([
  'mode=mix&ids=7', 'mode=mix&ids=7,7', 'mode=mix&ids=1,2,3,4',
  'mode=similar&ids=1,2', 'mode=similar&ids=-7', 'mode=mix&ids=7,1e2',
  'mode=similar&ids=9007199254740992', 'mode=other&ids=7',
])('rejects invalid discovery input %s before querying', async queryString => {
  const query = vi.fn<Database['query']>();
  const response = await request(createApp({ database: { query } })).get(endpoint + '?' + queryString);
  expect(response.status).toBe(400);
  expect(query).not.toHaveBeenCalled();
});

it('returns a missing-seed error instead of silently changing a mix', async () => {
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [{ seeds: [{ id: 7 }], results: [] }] });
  const response = await request(createApp({ database: { query } })).get(endpoint + '?mode=mix&ids=7,8');
  expect(response.status).toBe(404);
});

it('returns a valid empty mixture with ordered seeds and a bounded recommendation query', async () => {
  const data = { seeds: [{ id: 8, canonical_name: 'B' }, { id: 7, canonical_name: 'A' }], results: [] };
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [data] });
  const response = await request(createApp({ database: { query } })).get(endpoint + '?mode=mix&ids=8,7');
  expect(response.status).toBe(200);
  expect(response.body).toEqual({ data });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0][1]).toEqual([[8, 7], 24]);
});

it.each([['similar', [7]], ['mix', [7, 8]]])('includes card data only on bounded %s results', async (mode, ids) => {
  const seeds = ids.map(id => ({ id, canonical_name: 'Seed' }));
  const card = {
    id: 11, canonical_name: 'Cascadia', min_players: 1, max_players: 4, min_minutes: 30, max_minutes: 45,
    complexity: 1.9, item_type: 'base_game', parent_item_id: null, is_expansion: false,
    short_description: 'Construye hábitats y reúne fauna.',
    sources: [{ seed_id: 7, traits: [{ id: 1, kind: 'mechanic', name: 'Losetas' }] }]
  };
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [{ seeds, results: [card] }] });
  const response = await request(createApp({ database: { query } })).get(`${endpoint}?mode=${mode}&ids=${ids.join(',')}`);
  expect(response.status).toBe(200);
  expect(response.body.data).toEqual({ seeds, results: [card] });
  expect(query).toHaveBeenCalledTimes(1);
  const [sql, params] = query.mock.calls[0];
  expect(params).toEqual([ids, 24]);
  const ranked = sql.slice(sql.indexOf('ranked as ('), sql.indexOf('reasons as ('));
  for (const field of ['i.min_players', 'i.max_players', 'i.min_minutes', 'i.max_minutes', ' as complexity', 'i.is_expansion']) {
    expect(ranked).toContain(field);
  }
  expect(sql).toMatch(/limit \$2[\s\S]+card_details\.short_description[\s\S]+left join public\.items card_details on card_details\.id = r\.id/);
});

it('counts a shared generic mechanic once and assigns distinct evidence to as many seeds as possible', async () => {
  const solo = { id: 1, kind: 'mechanic', name: 'Solo' };
  const deck = { id: 2, kind: 'mechanic', name: 'Deck' };
  const worker = { id: 3, kind: 'mechanic', name: 'Worker' };
  const seeds = [{ id: 7 }, { id: 8 }, { id: 9 }];
  const results = [
    { id: 10, sources: [{ seed_id: 7, traits: [deck, solo] }, { seed_id: 8, traits: [worker, solo] }, { seed_id: 9, traits: [solo] }] },
    { id: 11, sources: [{ seed_id: 7, traits: [solo, deck] }, { seed_id: 8, traits: [solo] }, { seed_id: 9, traits: [solo] }] },
  ];
  const query = vi.fn<Database['query']>().mockResolvedValue({ rows: [{ seeds, results }] });
  const response = await request(createApp({ database: { query } })).get(endpoint + '?mode=mix&ids=7,8,9');
  expect(response.body.data.results.map((result: typeof results[number]) => result.sources)).toEqual([
    [{ seed_id: 7, traits: [deck] }, { seed_id: 8, traits: [worker] }, { seed_id: 9, traits: [solo] }],
    [{ seed_id: 7, traits: [deck] }, { seed_id: 8, traits: [solo] }],
  ]);
});
