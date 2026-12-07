// Translate ECMAScript whitespace to spaces before matching legacy aliases.
const whitespaceCodePoints = [
  '0009', '000A', '000B', '000C', '000D', '00A0', '1680',
  '2000', '2001', '2002', '2003', '2004', '2005', '2006', '2007', '2008', '2009', '200A',
  '2028', '2029', '202F', '205F', '3000', 'FEFF'
];
const whitespaceSql = `U&'\\${whitespaceCodePoints.join('\\')}'`;
const availabilitySql = `translate(coalesce(si.availability, ''), ${whitespaceSql}, repeat(' ', ${whitespaceCodePoints.length}))`;

export const publicOfferAvailabilitySql = `${availabilitySql} !~* '^ *(unavailable|no(_|[ -]+)disponible) *$'`;

export const publicInStockOfferSql = `regexp_replace(lower(btrim(${availabilitySql})), '[ -]+', '_', 'g') in (
  'available', 'in_stock', 'instock', 'disponible', 'low_stock', 'pocas_unidades'
)`;
