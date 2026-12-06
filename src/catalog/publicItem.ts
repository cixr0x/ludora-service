// Both catalog fields use the same 1–5 scale.
export const publicComplexitySql = `case when i.complexity between 1 and 5 then i.complexity
  when i.weight between 1 and 5 then i.weight end`;

export const itemSearchResultSelect = `
  i.id,
  i.canonical_name,
  i.canonical_name_es,
  i.image_url,
  i.image_url_es,
  i.item_type,
  i.parent_item_id,
  i.min_players,
  i.max_players,
  i.min_minutes,
  i.max_minutes,
  ${publicComplexitySql} as complexity,
  i.is_expansion
`;

export const relatedBaseGameConditions = `
    i.has_approved_listing = true
    and i.is_expansion = false
    and i.item_type = 'base_game'
    and i.parent_item_id is null`;
