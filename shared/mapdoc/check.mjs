/* Checks for the pure half of the map document format.
 *
 *   node shared/mapdoc/check.mjs                  # must pass
 *   node shared/mapdoc/check.mjs --prove-failure  # must fail, every case
 *
 * `--prove-failure` inverts every assertion, so a run that reports success proves the harness
 * is inert. Same discipline as `scripts/check.py`, and the reason is the same: a check nobody
 * has seen fail is a check nobody has checked.
 *
 * Each validation case is a negative control by construction: it takes a document that passes,
 * breaks exactly one thing, and asserts the error names that thing. Breaking something
 * adjacent would prove nothing.
 */

import {
  FORMAT, validate, expandClass, resolve, layerToMapLibre,
  applyJoin, checkRequire, interpolate, dotted, resolveFormat,
} from './mapdoc.mjs';

const invert = process.argv.includes('--prove-failure');
let pass = 0;
const failures = [];

function check(name, fn) {
  let ok;
  let detail = '';
  try {
    const result = fn();
    ok = result === true;
    if (!ok) detail = typeof result === 'string' ? result : `returned ${JSON.stringify(result)}`;
  } catch (error) {
    ok = false;
    detail = `threw ${error.message}`;
  }
  if (invert) ok = !ok;
  if (ok) pass += 1;
  else failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

/** A document that must validate. Every negative case below is this with one thing broken. */
const good = () => ({
  format: FORMAT,
  id: 'districts',
  name: 'Districts',
  window: { width: 900, height: 640, status: true },
  view: { basemap: 'simple', tilt: false },
  state: { showVacant: { kind: 'boolean', initial: false, control: 'Vacant only' } },
  sources: {
    districts: {
      type: 'geojson',
      data: '/data/districts.geo.json',
      featureId: 'district_id',
      require: { property: 'boundary', equals: 'water_included' },
      join: {
        from: '/data/districts.json', at: 'districts', on: 'district_id',
        fields: ['vacant', 'current_member.name'],
      },
    },
  },
  layers: [{
    id: 'fill',
    type: 'fill',
    source: 'districts',
    beforeId: '$ctx.beforeId',
    layout: { visibility: { when: '$state.showVacant', true: 'visible', false: 'visible' } },
    paint: { 'fill-color': '#4a6fa5' },
  }],
  legends: [{ title: 'Seat', rows: [{ swatch: '#4a6fa5', label: 'Filled' }] }],
  select: [{
    layer: 'fill',
    writes: null,
    title: 'District {district_id}',
    groups: [{ heading: 'Member', columns: ['Field', 'Value'], rows: [['Name', '{current_member.name}']] }],
  }],
});

// `writes: null` above is not a state key; drop it so the baseline is clean.
const baseline = () => {
  const doc = good();
  delete doc.select[0].writes;
  return doc;
};

const broken = (mutate) => {
  const doc = baseline();
  mutate(doc);
  return validate(doc);
};

/* -------------------------------------------------------------- validation */

check('a well-formed document validates', () => {
  const { ok, errors } = validate(baseline());
  return ok === true || `errors: ${errors.join('; ')}`;
});

check('a wrong format is rejected', () => {
  const { ok, errors } = broken((d) => { d.format = 'geojson'; });
  return ok === false && errors.some((e) => e.includes('format must be'));
});

check('an unknown top-level key is rejected, not ignored', () => {
  const { ok, errors } = broken((d) => { d.layer = []; });
  return ok === false && errors.some((e) => e.includes('unknown key "layer"'));
});

check('window.singleton is rejected with its reason', () => {
  const { ok, errors } = broken((d) => { d.window.singleton = true; });
  return ok === false && errors.some((e) => e.includes('singleton'));
});

check('an unknown basemap is rejected rather than falling back', () => {
  const { ok, errors } = broken((d) => { d.view.basemap = 'terrain'; });
  return ok === false && errors.some((e) => e.includes('view.basemap'));
});

check('a layer naming an undeclared source is rejected', () => {
  const { ok, errors } = broken((d) => { d.layers[0].source = 'nope'; });
  return ok === false && errors.some((e) => e.includes('source "nope" is not declared'));
});

check('a duplicate layer id is rejected', () => {
  const { ok, errors } = broken((d) => { d.layers.push({ ...d.layers[0] }); });
  return ok === false && errors.some((e) => e.includes('duplicate layer id'));
});

check('a select group without columns is rejected', () => {
  const { ok, errors } = broken((d) => { delete d.select[0].groups[0].columns; });
  return ok === false && errors.some((e) => e.includes('columns is required'));
});

check('a $state reference to an undeclared key is rejected', () => {
  const { ok, errors } = broken((d) => {
    d.layers[0].layout.visibility.when = '$state.showTypo';
  });
  return ok === false && errors.some((e) => e.includes('$state.showTypo'));
});

check('select.writes naming an undeclared state key is rejected', () => {
  const { ok, errors } = broken((d) => { d.select[0].writes = 'ghost'; });
  return ok === false && errors.some((e) => e.includes('writes "ghost"'));
});

check('a join without featureId is rejected', () => {
  const { ok, errors } = broken((d) => { delete d.sources.districts.featureId; });
  return ok === false && errors.some((e) => e.includes('needs featureId'));
});

check('a document with no sources is rejected', () => {
  const { ok, errors } = broken((d) => { d.sources = {}; });
  return ok === false && errors.some((e) => e.includes('at least one source'));
});

check('a select row {when} on a feature field is not read as a state ref', () => {
  const doc = baseline();
  doc.select[0].groups[0].rows.push(['Seat', { when: 'vacant', true: 'Vacant', false: 'Filled' }]);
  const { ok, errors } = validate(doc);
  return ok === true || `errors: ${errors.join('; ')}`;
});

check('validate reports every problem, not just the first', () => {
  const { errors } = broken((d) => {
    d.format = 'x';
    d.id = '';
    d.layers[0].source = 'nope';
  });
  return errors.length >= 3 || `only ${errors.length}`;
});

/* ----------------------------------------------------------------- classes */

check('a class expands to a step expression with one more colour than breaks', () => {
  const { colour } = expandClass({
    property: 'inflation_pct', breaks: [1, 2], colours: ['#a', '#b', '#c'],
  });
  return JSON.stringify(colour) === JSON.stringify(
    ['step', ['get', 'inflation_pct'], '#a', 1, '#b', 2, '#c'],
  ) || JSON.stringify(colour);
});

check('a class with mismatched colours throws rather than guessing', () => {
  try {
    expandClass({ property: 'p', breaks: [1, 2], colours: ['#a', '#b'] });
    return 'did not throw';
  } catch (error) {
    return error.message.includes('need 3 colours');
  }
});

check('legend rows derive from the same breaks as the paint', () => {
  const { rows } = expandClass({
    property: 'p', breaks: [1, 2], colours: ['#a', '#b', '#c'], labels: 'percent',
  });
  return rows.length === 3
    && rows[0].label === 'under 1%'
    && rows[1].label === '1% to 2%'
    && rows[2].label === '2% and over'
    || JSON.stringify(rows.map((r) => r.label));
});

check('a class carries the width channel when given one', () => {
  const { rows, width } = expandClass({
    property: 'p', breaks: [1], colours: ['#a', '#b'], widths: [1, 3],
  });
  return width !== undefined && rows[1].width === 3;
});

/* ------------------------------------------------------------ substitution */

check('$state.x yields the raw value', () => {
  return resolve('$state.on', { state: { on: true } }) === true;
});

check('$ctx.y yields the raw value', () => {
  return resolve('$ctx.beforeId', { ctx: { beforeId: 'places' } }) === 'places';
});

check('{when} picks a literal, so a constant-only slot gets a string', () => {
  const node = { when: '$state.on', true: 'visible', false: 'none' };
  return resolve(node, { state: { on: false } }) === 'none'
    && resolve(node, { state: { on: true } }) === 'visible';
});

check('substitution reaches inside nested expressions', () => {
  const out = resolve(['any', ['!', '$state.on'], ['==', ['get', 'x'], 1]], { state: { on: true } });
  return JSON.stringify(out) === JSON.stringify(['any', ['!', true], ['==', ['get', 'x'], 1]]);
});

check('a layer with a class gets its paint from the class, and may override', () => {
  const classes = { noise: { property: 'p', breaks: [1], colours: ['#a', '#b'], widths: [2, 4] } };
  const { layer } = layerToMapLibre(
    { id: 'l', type: 'line', source: 's', paint: { 'line-opacity': 0.5 } },
    { classes, state: {}, ctx: {} },
  );
  // No class named, so no class paint.
  if (layer.paint['line-color'] !== undefined) return 'class applied without being named';
  const { layer: classed } = layerToMapLibre(
    { id: 'l', type: 'line', source: 's', class: 'noise', paint: { 'line-opacity': 0.5 } },
    { classes, state: {}, ctx: {} },
  );
  return Array.isArray(classed.paint['line-color'])
    && classed.paint['line-width'] !== undefined
    && classed.paint['line-opacity'] === 0.5;
});

check('beforeId resolves through $ctx', () => {
  const { beforeId } = layerToMapLibre(
    { id: 'l', type: 'fill', source: 's', beforeId: '$ctx.beforeId' },
    { state: {}, ctx: { beforeId: 'places' } },
  );
  return beforeId === 'places';
});

check('an omitted beforeId stays undefined, meaning on top', () => {
  const { beforeId } = layerToMapLibre(
    { id: 'l', type: 'fill', source: 's' }, { state: {}, ctx: { beforeId: 'places' } },
  );
  return beforeId === undefined;
});

/* -------------------------------------------------------------------- join */

const collection = {
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { district_id: 1, boundary: 'water_included' }, geometry: {} },
    { type: 'Feature', properties: { district_id: 2, boundary: 'water_included' }, geometry: {} },
  ],
};

check('a join copies dotted fields onto feature properties', () => {
  const { features, missed } = applyJoin(collection, {
    featureId: 'district_id',
    join: {
      from: 'x', at: 'districts', on: 'district_id', fields: ['vacant', 'current_member.name'],
      side: {
        districts: [
          { district_id: 1, vacant: false, current_member: { name: 'Marte' } },
          { district_id: 2, vacant: true, current_member: null },
        ],
      },
    },
  });
  return missed.length === 0
    && features[0].properties['current_member.name'] === 'Marte'
    && features[1].properties['current_member.name'] === undefined
    && features[1].properties.vacant === true;
});

check('a join reports unmatched feature keys rather than dropping them silently', () => {
  const { features, missed } = applyJoin(collection, {
    featureId: 'district_id',
    join: { from: 'x', at: 'districts', on: 'district_id', fields: [], side: { districts: [{ district_id: 1 }] } },
  });
  return missed.length === 1 && missed[0] === 2 && features.length === 1;
});

check('a join against a non-array throws and names the path', () => {
  try {
    applyJoin(collection, {
      featureId: 'district_id',
      join: { from: '/d.json', at: 'nope', on: 'id', side: { districts: [] } },
    });
    return 'did not throw';
  } catch (error) {
    return error.message.includes('/d.json') && error.message.includes('nope');
  }
});

check('no join leaves features untouched', () => {
  const { features, missed } = applyJoin(collection, { featureId: 'district_id' });
  return features === collection.features && missed.length === 0;
});

/* ----------------------------------------------------------------- require */

check('require passes when every feature carries the value', () => {
  return checkRequire(collection, { property: 'boundary', equals: 'water_included' }, 's') === null;
});

check('require fails on land geometry and names what it found', () => {
  const land = {
    features: [{ properties: { boundary: 'land' } }, { properties: { boundary: 'land' } }],
  };
  const msg = checkRequire(land, { property: 'boundary', equals: 'water_included' }, 'districts');
  return typeof msg === 'string' && msg.includes('"land"') && msg.includes('districts');
});

check('require fails when only some features are wrong', () => {
  const mixed = {
    features: [
      { properties: { boundary: 'water_included' } },
      { properties: { boundary: 'land' } },
    ],
  };
  return checkRequire(mixed, { property: 'boundary', equals: 'water_included' }, 's') !== null;
});

/* ----------------------------------------------------------- interpolation */

check('{field} fills from properties', () => {
  return interpolate('District {district_id}', { district_id: 7 }) === 'District 7';
});

check('a dotted {a.b} traverses the joined object', () => {
  return interpolate('{current_member.name}', { 'current_member.name': 'Marte' }) === 'Marte';
});

check('a missing field renders an em dash, not "undefined"', () => {
  return interpolate('{nope}', {}) === '—';
});

check('dotted() returns undefined rather than throwing on a missing hop', () => {
  return dotted({ a: null }, 'a.b.c') === undefined;
});

/* -------------------------------------------------------------- resolution */

check('resolveFormat reads format from anywhere in the object', () => {
  // Keys sorted, so `format` is not in any fixed prefix. This is the case byte-sniffing
  // misses and the reason resolution parses.
  const text = JSON.stringify({ credit: 'x', zzz: 1, format: FORMAT, id: 'a' });
  const found = resolveFormat(text);
  return found !== null && found.format === FORMAT;
});

check('resolveFormat rejects invalid JSON without throwing', () => {
  return resolveFormat('{not json') === null;
});

check('resolveFormat rejects a JSON array', () => {
  return resolveFormat('[1,2,3]') === null;
});

check('resolveFormat rejects an object with no format key', () => {
  return resolveFormat('{"id":"a"}') === null;
});

/* ------------------------------------------------------------------ report */

const total = pass + failures.length;
if (invert) {
  if (failures.length === total) {
    console.log(`--prove-failure: all ${total} checks failed, as they must. The harness can fail.`);
    process.exit(0);
  }
  console.error(`--prove-failure: ${pass} of ${total} checks still PASSED when inverted.`);
  console.error('Those checks assert something that is true either way, so they check nothing:');
  for (const line of failures) void line;
  process.exit(1);
}

if (failures.length) {
  console.error(`FAIL: ${failures.length} of ${total}`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log(`PASS: ${total} checks`);
