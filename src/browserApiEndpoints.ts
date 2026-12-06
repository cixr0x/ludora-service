// Fixed endpoint templates emitted by the public browser client.
export const browserApiEndpoints = new Set([
  '/api/contact',
  '/api/events/banner',
  '/api/events/:id/stats/:action',
  '/api/front-page',
  '/api/items',
  '/api/items/:id',
  '/api/items/:id/expansions',
  '/api/items/:id/related',
  '/api/items/discovery',
  '/api/items/discovery/guide',
  '/api/items/discovery/popular',
  '/api/items/filter-options',
  '/api/items/ludoscopio',
  '/api/items/search-results',
  '/api/items/semantic-search',
  '/api/items/summary',
]);
