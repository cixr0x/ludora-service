import { itemSearchResultSelect, publicComplexitySql, relatedBaseGameConditions } from './publicItem.js';
import { publicInStockOfferSql } from './offerVisibility.js';

const levels = new Map<string, [number, number] | null>([
  ['any', null], ['light', [0, 2]], ['medium', [2, 3.5]], ['heavy', [3.5, 5]]
]);
const styles = new Map<string, string[]>([
  ['any', []], ['cooperative', ['Cooperative Game']], ['teams', ['Team-Based Game']],
  ['negotiation', ['Negotiation']],
  ['competitive', ['Race', 'End Game Bonuses', 'Highest-Lowest Scoring', 'Hidden Victory Points',
    'Victory Points as a Resource', 'Take That', 'Player Elimination', 'Tug of War']]
]);
const moods = new Map<string, { categories: string[]; mechanics: string[] }>([
  ['any', { categories: [], mechanics: [] }],
  ['party', { categories: ['Party Game', 'Humor'], mechanics: ['Acting', 'Singing'] }],
  ['mystery', { categories: ['Murder / Mystery', 'Deduction'], mechanics: ['Deduction'] }],
  ['strategy', { categories: ['Abstract Strategy'], mechanics: ['Worker Placement', 'Deck, Bag, and Pool Building'] }],
  ['storytelling', { categories: [], mechanics: ['Storytelling'] }],
  ['calm', { categories: ['Puzzle'], mechanics: ['Pattern Building', 'Tile Placement'] }]
]);
const interactions = new Map<string, string[]>([
  ['any', []], ['direct', ['Take That', 'Negotiation', 'Trading', 'Tug of War']],
  ['indirect', ['Worker Placement', 'Open Drafting']]
]);
const readingLevels = new Map<string, number | null>([['any', null], ['none', 1], ['little', 2], ['moderate', 3]]);

function optionalInteger(value: unknown, max: number): number | null | undefined {
  if (value === 'any') return null;
  if (typeof value === 'string' && /^[1-9]\d{0,6}$/.test(value) && Number(value) <= max) return Number(value);
}

export function guideParameters(query: Record<string, unknown>): unknown[] | undefined {
  const { players, minutes = 'any', complexity = 'any', style = 'any', mood = 'any',
    age = 'any', reading = 'any', budget = 'any', interaction = 'any' } = query;
  const largeGroup = players === '6+';
  if (typeof players !== 'string' || (!largeGroup && !/^[1-9]\d?$/.test(players))) return;
  if (typeof minutes !== 'string' || !['any', '15', '30', '45', '60', '90', '120', '180'].includes(minutes)) return;
  if (typeof complexity !== 'string' || !levels.has(complexity) || typeof style !== 'string' || !styles.has(style)) return;
  if (typeof mood !== 'string' || typeof reading !== 'string' || !readingLevels.has(reading) ||
      typeof interaction !== 'string' || !interactions.has(interaction)) return;
  const range = levels.get(complexity);
  const moodTraits = moods.get(mood);
  const maxAge = optionalInteger(age, 99);
  const maxBudget = optionalInteger(budget, 1_000_000);
  if (!moodTraits || maxAge === undefined || maxBudget === undefined) return;
  return [largeGroup ? 6 : Number(players), minutes === 'any' ? null : Number(minutes), range?.[0] ?? null, range?.[1] ?? null,
    styles.get(style), maxAge, readingLevels.get(reading), maxBudget, moodTraits.categories, moodTraits.mechanics,
    interactions.get(interaction), style === 'competitive', largeGroup];
}

// Match the public price convention of preferring the source URL, then the listing URL.
const offerUrl = `coalesce(
  case when btrim(si.source_url) ~* '^https?://[^/?#[:space:]]+' then btrim(si.source_url) end,
  btrim(si.source_listing_url)
)`;

const eligibleOffersSql = `
  from store_items si join stores s on s.id = si.store_id
  where $8::numeric is not null and si.item_id = any((select array_agg(id) from eligible)::bigint[])
    and si.is_boardgame = true and si.is_boardgame_confirmed = true
    and si.listing_status = 'LISTED' and si.store_active = true and s.active = true
    and nullif(btrim(s.name), '') is not null
    and upper(btrim(si.currency)) = 'MXN' and si.price > 0 and si.price <= $8
    and ${publicInStockOfferSql}
    and ${offerUrl} ~* '^https?://([a-z0-9-]+[.])+[a-z][a-z0-9-]*[.]?(:[0-9]+)?([/?#]|$)'
    and ${offerUrl} !~* '^https?://[^/?#:]+[.](localhost|local|internal)[.]?(:[0-9]+)?([/?#]|$)'
    and not exists (select 1 from store_item_additional_items extra where extra.store_item_id = si.id)
`;

const guideOrder = 'e.preference_score desc, e.rating desc nulls last, e.canonical_name, e.id';

export const guideSql = `
  with mechanic_matches as (
    select im.item_id,
      min(coalesce(nullif(btrim(bm.name_es), ''), bm.name)) filter (where bm.name = any($5::text[])) as matched_style,
      min(coalesce(nullif(btrim(bm.name_es), ''), bm.name)) filter (where bm.name = any($10::text[])) as matched_mood,
      min(coalesce(nullif(btrim(bm.name_es), ''), bm.name)) filter (where bm.name = any($11::text[])) as matched_interaction,
      bool_or(bm.name in ('Cooperative Game', 'Team-Based Game')) as group_mode
    from item_mechanics im join boardgame_mechanics bm on bm.id = im.mechanic_id
    where bm.name = any($5::text[] || $10::text[] || $11::text[] ||
      case when $12::boolean then array['Cooperative Game', 'Team-Based Game'] else array[]::text[] end)
    group by im.item_id
  ), mood_categories as (
    select ic.item_id, min(coalesce(nullif(btrim(bc.name_es), ''), bc.name)) as matched_mood
    from item_categories ic join boardgame_categories bc on bc.id = ic.category_id
    where bc.name = any($9::text[])
    group by ic.item_id
  ), eligible as materialized (
    select i.id, i.rating, i.canonical_name, mechanics.matched_style,
      coalesce(categories.matched_mood, mechanics.matched_mood) as matched_mood, mechanics.matched_interaction,
      ((coalesce(categories.matched_mood, mechanics.matched_mood) is not null)::integer +
        (mechanics.matched_interaction is not null)::integer) as preference_score
    from active_item i
    left join public.items language on language.id = i.id and $7::integer is not null
    left join mechanic_matches mechanics on mechanics.item_id = i.id
    left join mood_categories categories on categories.item_id = i.id
    where ${relatedBaseGameConditions}
      and i.min_players between 1 and (case when $13::boolean then i.max_players else $1 end) and i.max_players >= $1
      and ($2::integer is null or (i.max_minutes > 0 and i.max_minutes <= $2))
      and ($3::numeric is null or ((${publicComplexitySql}) > $3 and (${publicComplexitySql}) <= $4::numeric))
      and (cardinality($5::text[]) = 0 or mechanics.matched_style is not null)
      and (not $12::boolean or not coalesce(mechanics.group_mode, false))
      and ($6::integer is null or i.min_age between 1 and $6)
      and ($7::integer is null or language.language_dependence between 1 and $7)
  ), budget_prices as materialized (
    select si.item_id, min(si.price) as minimum_price_mxn
    ${eligibleOffersSql}
    group by si.item_id
  ), candidates as (
    select e.*, price.minimum_price_mxn
    from eligible e left join budget_prices price on price.item_id = e.id
    where ($8::numeric is null or price.minimum_price_mxn is not null)
    order by ${guideOrder}
    limit 3
  )
  select ${itemSearchResultSelect}, card_details.short_description,
    i.min_age, case when $7::integer is not null then card_details.language_dependence end as language_dependence,
    e.minimum_price_mxn, e.matched_style, e.matched_mood, e.matched_interaction
  from candidates e join active_item i on i.id = e.id
  left join public.items card_details on card_details.id = i.id
  order by ${guideOrder}
`;
