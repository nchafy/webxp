/* Checks for the pure half of the map document format.
 *
 *   node shared/mapdoc/check.mjs
 *   node shared/mapdoc/check.mjs --self-test   # proves this harness reports a vacuous check
 *
 * EVERY CHECK CARRIES ITS OWN NEGATIVE CONTROL, and the control runs on every run.
 *
 * The first version of this file took `--prove-failure` and implemented it as `ok = !ok` —
 * inverting the *result* of each assertion rather than the code under test. That is
 * tautological: the inverted run succeeds exactly when the normal run succeeds, so it cannot
 * distinguish a real check from `check('x', () => true)`. It reported "all 40 checks failed, as
 * they must" with a deliberately vacuous check present. A harness that cannot fail is worse
 * than no harness, because it reports clean.
 *
 * So `check(name, must, mustNot)` takes two functions. `must` has to hold; `mustNot` has to
 * NOT hold, and it is the same code path with one thing broken. A vacuous `must` is caught
 * because its `mustNot` returns true as well. There is no flag to forget.
 *
 * `--self-test` adds one deliberately vacuous pair and requires this harness to name it. That
 * is the check on the checker, and it is the thing the old flag only pretended to be.
 */

import {
  FORMAT, validate, expandClass, resolve, layerToMapLibre,
  applyJoin, checkRequire, interpolate, dotted, resolveFormat,
} from './mapdoc.mjs';

const selfTest = process.argv.includes('--self-test');
const results = [];

/**
 * @param {string} name
 * @param {() => boolean|string} must     Has to return true.
 * @param {() => boolean|string} mustNot  Has to NOT return true — the negative control.
 */
function check(name, must, mustNot) {
  const run = (fn) => {
    try {
      return fn() === true;
    } catch {
      return false;
    }
  };
  if (typeof mustNot !== 'function') {
    results.push({ name, problem: 'has no negative control' });
    return;
  }
  const held = run(must);
  const controlHeld = run(mustNot);
  if (!held) results.push({ name, problem: 'the assertion did not hold' });
  else if (controlHeld) {
    results.push({
      name,
      problem: 'VACUOUS — the negative control also held, so this check asserts nothing',
    });
  }
}

/** A document that must validate. Negative controls below break exactly one thing in it. */
const baseline = () => ({
  format: FORMAT,
  id: 'districts',
  name: 'Districts',
  view: { basemap: 'simple', tilt: false, camera: { bounds: [[-74, 40], [-73, 41]] } },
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
    title: 'District {district_id}',
    groups: [{
      heading: 'Member', columns: ['Field', 'Value'],
      rows: [['Name', '{current_member.name}']],
    }],
  }],
});

const broken = (mutate) => {
  const doc = baseline();
  mutate(doc);
  return validate(doc);
};
/** Does validation reject for a reason containing `phrase`? */
const rejectedFor = (phrase, mutate) => {
  const { ok, errors } = broken(mutate);
  return ok === false && errors.some((e) => e.includes(phrase));
};
/** The control for every rejection check: the untouched baseline must NOT be rejected for it. */
const baselineRejectedFor = (phrase) => {
  const { ok, errors } = validate(baseline());
  return ok === false && errors.some((e) => e.includes(phrase));
};

/* -------------------------------------------------------------- validation */

check('a well-formed document validates',
  () => validate(baseline()).ok === true,
  // Control: the same predicate over a document with a wrecked format must not hold.
  () => validate({ ...baseline(), format: 'nope' }).ok === true);

for (const [name, phrase, mutate] of [
  ['a wrong format is rejected', 'format must be', (d) => { d.format = 'geojson'; }],
  ['an unknown top-level key is rejected', 'unknown key "layer"', (d) => { d.layer = []; }],
  ['a window key is rejected with its reason', 'window is not supported',
    (d) => { d.window = { width: 10 }; }],
  ['a styles key is rejected', 'styles is not supported', (d) => { d.styles = ['a.css']; }],
  ['an unimplemented hooks key is rejected', 'not implemented',
    (d) => { d.hooks = { data: './h.mjs' }; }],
  ['an unknown nested view key is rejected', 'view: unknown key "centre"',
    (d) => { d.view.centre = [0, 0]; }],
  ['an unknown layer key is rejected', 'unknown key "paintt"',
    (d) => { d.layers[0].paintt = {}; }],
  ['an unknown source key is rejected', 'unknown key "joins"',
    (d) => { d.sources.districts.joins = {}; }],
  ['an unknown basemap is rejected', 'view.basemap', (d) => { d.view.basemap = 'terrain'; }],
  ['a layer naming an undeclared source is rejected', 'is not declared',
    (d) => { d.layers[0].source = 'nope'; }],
  ['a duplicate layer id is rejected', 'duplicate layer id',
    (d) => { d.layers.push({ ...d.layers[0] }); }],
  ['a select group without columns is rejected', 'columns is required',
    (d) => { delete d.select[0].groups[0].columns; }],
  ['a $state reference to an undeclared key is rejected', '$state.showTypo',
    (d) => { d.layers[0].layout.visibility.when = '$state.showTypo'; }],
  ['select.writes naming an undeclared key is rejected', 'writes "ghost"',
    (d) => { d.select[0].writes = 'ghost'; }],
  ['a join without featureId is rejected', 'needs featureId',
    (d) => { delete d.sources.districts.featureId; }],
  ['a document with no sources is rejected', 'at least one source',
    (d) => { d.sources = {}; }],
  ['a non-boolean state key with a control is rejected', 'only a boolean may declare a control',
    (d) => { d.state.opacity = { kind: 'number', initial: 0.5, control: 'Opacity' }; }],
  ['a bare-field gate is rejected', 'not a bare field name',
    (d) => { d.legends[0].when = 'showVacant'; }],
  ['a gate on an undeclared state key is rejected', '$state.nope is not a declared',
    (d) => { d.select[0].when = '$state.nope'; }],
  ['a background layer with a source is rejected', 'takes no source',
    (d) => { d.layers.push({ id: 'bg', type: 'background', source: 'districts' }); }],
  ['a class with no breaks is rejected at validation', 'at least one break',
    (d) => { d.classes = { c: { property: 'p', breaks: [], colours: ['#a'] } }; }],
  ['a class with descending breaks is rejected', 'must ascend',
    (d) => { d.classes = { c: { property: 'p', breaks: [3, 1], colours: ['#a', '#b', '#c'] } }; }],
]) {
  check(name, () => rejectedFor(phrase, mutate), () => baselineRejectedFor(phrase));
}

check('a background layer with no source validates',
  () => {
    const doc = baseline();
    doc.layers.push({ id: 'dim', type: 'background', paint: { 'background-color': '#000' } });
    return validate(doc).ok === true;
  },
  // Control: a non-background layer with no source must still be rejected, so the exemption
  // is for `background` specifically and not a hole for every layer.
  () => {
    const doc = baseline();
    doc.layers.push({ id: 'dim', type: 'fill', paint: {} });
    return validate(doc).ok === true;
  });

check('a select row {when} on a feature field is not read as a state ref',
  () => {
    const doc = baseline();
    doc.select[0].groups[0].rows.push(['Seat', { when: 'vacant', true: 'V', false: 'F' }]);
    return validate(doc).ok === true;
  },
  // Control: the same shape in a *gate* position must be rejected, which is what proves the
  // distinction between a row scope and a gate scope is real.
  () => {
    const doc = baseline();
    doc.legends[0].when = 'vacant';
    return validate(doc).ok === true;
  });

check('validate reports every problem, not just the first',
  () => broken((d) => { d.format = 'x'; d.id = ''; d.layers[0].source = 'nope'; }).errors.length >= 3,
  () => validate(baseline()).errors.length >= 3);

/* ----------------------------------------------------------------- classes */

check('a class expands to a step expression with one more colour than breaks',
  () => JSON.stringify(expandClass({ property: 'p', breaks: [1, 2], colours: ['#a', '#b', '#c'] }).colour)
    === JSON.stringify(['step', ['get', 'p'], '#a', 1, '#b', 2, '#c']),
  // Control: a different break set must not produce that same expression.
  () => JSON.stringify(expandClass({ property: 'p', breaks: [9, 9.5], colours: ['#a', '#b', '#c'] }).colour)
    === JSON.stringify(['step', ['get', 'p'], '#a', 1, '#b', 2, '#c']));

check('a class with mismatched colours throws',
  () => {
    try {
      expandClass({ property: 'p', breaks: [1, 2], colours: ['#a', '#b'] });
      return false;
    } catch (error) { return error.message.includes('need 3 colours'); }
  },
  () => {
    try {
      expandClass({ property: 'p', breaks: [1, 2], colours: ['#a', '#b', '#c'] });
      return false;
    } catch (error) { return error.message.includes('need 3 colours'); }
  });

check('a class with zero breaks throws rather than emitting a 3-argument step',
  () => {
    try {
      expandClass({ property: 'p', breaks: [], colours: ['#a'] });
      return false;
    } catch (error) { return error.message.includes('at least one break'); }
  },
  () => {
    try {
      expandClass({ property: 'p', breaks: [1], colours: ['#a', '#b'] });
      return false;
    } catch (error) { return error.message.includes('at least one break'); }
  });

check('legend rows derive from the same breaks as the paint',
  () => {
    const { rows } = expandClass({
      property: 'p', breaks: [1, 2], colours: ['#a', '#b', '#c'], labels: 'percent',
    });
    return rows.length === 3 && rows[0].label === 'under 1%'
      && rows[1].label === '1% to 2%' && rows[2].label === '2% and over';
  },
  // Control: moving a break must change the labels. If it does not, the legend is not derived.
  () => {
    const { rows } = expandClass({
      property: 'p', breaks: [1, 7], colours: ['#a', '#b', '#c'], labels: 'percent',
    });
    return rows[1].label === '1% to 2%';
  });

check('a class carries the width channel when given one',
  () => {
    const { rows, width } = expandClass({
      property: 'p', breaks: [1], colours: ['#a', '#b'], widths: [1, 3],
    });
    return width !== undefined && rows[1].width === 3;
  },
  () => {
    const { rows, width } = expandClass({ property: 'p', breaks: [1], colours: ['#a', '#b'] });
    return width !== undefined && rows[1].width === 3;
  });

/* ------------------------------------------------------------ substitution */

check('$state.x yields the raw value',
  () => resolve('$state.on', { state: { on: true } }) === true,
  () => resolve('$state.on', { state: { on: false } }) === true);

check('$state reaches a dotted path into a feature-kind value',
  () => resolve('$state.picked.district_id', { state: { picked: { district_id: 7 } } }) === 7,
  () => resolve('$state.picked.district_id', { state: { picked: null } }) === 7);

check('$ctx.y yields the raw value',
  () => resolve('$ctx.beforeId', { ctx: { beforeId: 'places' } }) === 'places',
  () => resolve('$ctx.beforeId', { ctx: {} }) === 'places');

check('{when} picks a literal, so a constant-only slot gets a string',
  () => resolve({ when: '$state.on', true: 'visible', false: 'none' }, { state: { on: false } }) === 'none',
  () => resolve({ when: '$state.on', true: 'visible', false: 'none' }, { state: { on: true } }) === 'none');

check('{when} on $ctx reads the render context, not state',
  () => resolve({ when: '$ctx.basemap', true: 'a', false: 'b' }, { ctx: { basemap: 'satellite' }, state: {} }) === 'a',
  // Control: before the fix this looked the key up in state, found nothing, and always took
  // the false branch. An empty ctx must therefore give 'b'.
  () => resolve({ when: '$ctx.basemap', true: 'a', false: 'b' }, { ctx: {}, state: {} }) === 'a');

check('{when} with a missing branch throws rather than emitting undefined',
  () => {
    try {
      resolve({ when: '$state.on', true: 'visible' }, { state: { on: false } });
      return false;
    } catch (error) { return error.message.includes('both a true and a false'); }
  },
  () => {
    try {
      resolve({ when: '$state.on', true: 'visible', false: 'none' }, { state: { on: false } });
      return false;
    } catch (error) { return error.message.includes('both a true and a false'); }
  });

check('substitution reaches inside nested expressions',
  () => JSON.stringify(resolve(['any', ['!', '$state.on'], ['==', ['get', 'x'], 1]], { state: { on: true } }))
    === JSON.stringify(['any', ['!', true], ['==', ['get', 'x'], 1]]),
  () => JSON.stringify(resolve(['any', ['!', '$state.on'], ['==', ['get', 'x'], 1]], { state: { on: false } }))
    === JSON.stringify(['any', ['!', true], ['==', ['get', 'x'], 1]]));

const CLASSES = { noise: { property: 'p', breaks: [1], colours: ['#a', '#b'], widths: [2, 4] } };

check('a layer takes its paint from a named class, and may override',
  () => {
    const { layer } = layerToMapLibre(
      { id: 'l', type: 'line', source: 's', class: 'noise', paint: { 'line-opacity': 0.5 } },
      { classes: CLASSES, state: {}, ctx: {} },
    );
    return Array.isArray(layer.paint['line-color'])
      && layer.paint['line-width'] !== undefined && layer.paint['line-opacity'] === 0.5;
  },
  // Control: without naming the class, no class paint may appear.
  () => {
    const { layer } = layerToMapLibre(
      { id: 'l', type: 'line', source: 's', paint: { 'line-opacity': 0.5 } },
      { classes: CLASSES, state: {}, ctx: {} },
    );
    return Array.isArray(layer.paint['line-color']);
  });

check('a class on a layer type it cannot drive throws',
  () => {
    try {
      layerToMapLibre({ id: 'l', type: 'symbol', source: 's', class: 'noise' },
        { classes: CLASSES, state: {}, ctx: {} });
      return false;
    } catch (error) { return error.message.includes('cannot drive a "symbol"'); }
  },
  () => {
    try {
      layerToMapLibre({ id: 'l', type: 'fill', source: 's', class: 'noise' },
        { classes: CLASSES, state: {}, ctx: {} });
      return false;
    } catch (error) { return error.message.includes('cannot drive'); }
  });

check('minzoom and maxzoom are carried through, not dropped',
  () => {
    const { layer } = layerToMapLibre({ id: 'l', type: 'fill', source: 's', minzoom: 12, maxzoom: 16 },
      { state: {}, ctx: {} });
    return layer.minzoom === 12 && layer.maxzoom === 16;
  },
  () => {
    const { layer } = layerToMapLibre({ id: 'l', type: 'fill', source: 's' }, { state: {}, ctx: {} });
    return layer.minzoom === 12 && layer.maxzoom === 16;
  });

check('a filter resolving to undefined throws instead of reaching MapLibre',
  () => {
    try {
      layerToMapLibre({ id: 'l', type: 'fill', source: 's', filter: '$state.missing' },
        { state: {}, ctx: {} });
      return false;
    } catch (error) { return error.message.includes('filter resolved to undefined'); }
  },
  () => {
    try {
      layerToMapLibre({ id: 'l', type: 'fill', source: 's', filter: ['==', 1, 1] },
        { state: {}, ctx: {} });
      return false;
    } catch (error) { return error.message.includes('filter resolved to undefined'); }
  });

check('beforeId resolves through $ctx, and an omitted one stays undefined',
  () => layerToMapLibre({ id: 'l', type: 'fill', source: 's', beforeId: '$ctx.beforeId' },
    { state: {}, ctx: { beforeId: 'places' } }).beforeId === 'places'
    && layerToMapLibre({ id: 'l', type: 'fill', source: 's' },
      { state: {}, ctx: { beforeId: 'places' } }).beforeId === undefined,
  () => layerToMapLibre({ id: 'l', type: 'fill', source: 's' },
    { state: {}, ctx: { beforeId: 'places' } }).beforeId === 'places');

/* -------------------------------------------------------------------- join */

const collection = () => ({
  type: 'FeatureCollection',
  features: [
    { type: 'Feature', properties: { district_id: 1, boundary: 'water_included' }, geometry: {} },
    { type: 'Feature', properties: { district_id: 2, boundary: 'water_included' }, geometry: {} },
  ],
});
const joinWith = (side, on = 'district_id') => applyJoin(collection(), {
  featureId: 'district_id',
  join: { from: '/d.json', at: 'districts', on, fields: ['vacant', 'current_member.name'], side: { districts: side } },
});

check('a join copies dotted fields onto feature properties',
  () => {
    const { features, missed } = joinWith([
      { district_id: 1, vacant: false, current_member: { name: 'Marte' } },
      { district_id: 2, vacant: true, current_member: null },
    ]);
    return missed.length === 0
      && features[0].properties['current_member.name'] === 'Marte'
      && features[1].properties.vacant === true;
  },
  () => {
    const { features } = joinWith([{ district_id: 1, vacant: false, current_member: { name: 'Marte' } }]);
    return features.length === 2;
  });

check('a join reports unmatched feature keys rather than dropping them silently',
  () => {
    const { features, missed } = joinWith([{ district_id: 1 }]);
    return missed.length === 1 && missed[0] === 2 && features.length === 1;
  },
  () => {
    const { missed } = joinWith([{ district_id: 1 }, { district_id: 2 }]);
    return missed.length === 1;
  });

check('a duplicate side key is reported, not resolved by iteration order',
  () => {
    const { problems } = joinWith([
      { district_id: 1, vacant: false }, { district_id: 1, vacant: true }, { district_id: 2 },
    ]);
    return problems.some((p) => p.includes('appears more than once'));
  },
  () => joinWith([{ district_id: 1 }, { district_id: 2 }])
    .problems.some((p) => p.includes('appears more than once')));

check('a keyless side row is reported and does not capture keyless features',
  () => {
    const { problems } = joinWith([{ district_id: 1 }, { district_id: 2 }, { vacant: true }]);
    return problems.some((p) => p.includes('has no "district_id"'));
  },
  () => joinWith([{ district_id: 1 }, { district_id: 2 }])
    .problems.some((p) => p.includes('has no "district_id"')));

check('a feature with no key misses rather than joining onto a keyless row',
  () => {
    const partial = {
      features: [{ properties: { other: 9 } }, { properties: { district_id: 1 } }],
    };
    const { features, missed } = applyJoin(partial, {
      featureId: 'district_id',
      join: { from: 'x', on: 'district_id', fields: ['name'], side: [{ name: 'keyless' }, { district_id: 1, name: 'first' }] },
    });
    return missed.length === 1 && features.length === 1
      && features[0].properties.name === 'first';
  },
  () => {
    const partial = { features: [{ properties: { district_id: 1 } }] };
    const { missed } = applyJoin(partial, {
      featureId: 'district_id',
      join: { from: 'x', on: 'district_id', fields: ['name'], side: [{ district_id: 1, name: 'first' }] },
    });
    return missed.length === 1;
  });

check('a dotted join key resolves instead of emptying the map',
  () => {
    const nested = {
      features: [{ properties: { district_id: 1 } }],
    };
    const { features, missed } = applyJoin(nested, {
      featureId: 'district_id',
      join: { from: 'x', on: 'ids.district_id', fields: ['name'], side: [{ ids: { district_id: 1 }, name: 'deep' }] },
    });
    return missed.length === 0 && features[0].properties.name === 'deep';
  },
  () => {
    const nested = { features: [{ properties: { district_id: 1 } }] };
    return applyJoin(nested, {
      featureId: 'district_id',
      join: { from: 'x', on: 'ids.nope', fields: ['name'], side: [{ ids: { district_id: 1 }, name: 'deep' }] },
    }).missed.length === 0;
  });

check('a join against a non-array throws and names the path',
  () => {
    try {
      applyJoin(collection(), {
        featureId: 'district_id',
        join: { from: '/d.json', at: 'nope', on: 'id', side: { districts: [] } },
      });
      return false;
    } catch (error) { return error.message.includes('/d.json') && error.message.includes('nope'); }
  },
  () => {
    try {
      applyJoin(collection(), {
        featureId: 'district_id',
        join: { from: '/d.json', at: 'districts', on: 'id', side: { districts: [] } },
      });
      return false;
    } catch (error) { return error.message.includes('nope'); }
  });

/* ----------------------------------------------------------------- require */

const REQ = { property: 'boundary', equals: 'water_included' };

check('require passes when every feature carries the value',
  () => checkRequire(collection(), REQ, 's') === null,
  () => checkRequire({ features: [{ properties: { boundary: 'land' } }] }, REQ, 's') === null);

check('require fails on land geometry and names what it found',
  () => {
    const msg = checkRequire({ features: [{ properties: { boundary: 'land' } }] }, REQ, 'districts');
    return typeof msg === 'string' && msg.includes('"land"') && msg.includes('districts');
  },
  () => typeof checkRequire(collection(), REQ, 'districts') === 'string');

check('require fails when only some features are wrong',
  () => checkRequire({
    features: [{ properties: { boundary: 'water_included' } }, { properties: { boundary: 'land' } }],
  }, REQ, 's') !== null,
  () => checkRequire(collection(), REQ, 's') !== null);

check('require fails on an empty feature list rather than passing vacuously',
  () => typeof checkRequire({ features: [] }, REQ, 's') === 'string',
  () => typeof checkRequire(collection(), REQ, 's') === 'string');

/* ----------------------------------------------------------- interpolation */

check('{field} fills from properties',
  () => interpolate('District {district_id}', { district_id: 7 }) === 'District 7',
  () => interpolate('District {district_id}', { other: 7 }) === 'District 7');

check('a dotted {a.b} traverses the joined object',
  () => interpolate('{current_member.name}', { 'current_member.name': 'Marte' }) === 'Marte'
    && interpolate('{a.b}', { a: { b: 'deep' } }) === 'deep',
  () => interpolate('{current_member.name}', {}) === 'Marte');

check('a missing field renders an em dash, not "undefined"',
  () => interpolate('{nope}', {}) === '—',
  () => interpolate('{nope}', { nope: 'here' }) === '—');

check('a zero or false value renders rather than reading as absent',
  () => interpolate('{n}', { n: 0 }) === '0' && interpolate('{b}', { b: false }) === 'false',
  () => interpolate('{n}', { n: 0 }) === '—');

check('a prototype member is not reachable as a field',
  () => interpolate('{constructor}', {}) === '—' && dotted({}, 'toString') === undefined,
  () => interpolate('{constructor}', { constructor: 'own' }) === '—');

check('dotted() returns undefined rather than throwing on a missing hop',
  () => dotted({ a: null }, 'a.b.c') === undefined,
  () => dotted({ a: { b: { c: 1 } } }, 'a.b.c') === undefined);

/* -------------------------------------------------------------- resolution */

check('resolveFormat reads format from anywhere in the object',
  // Keys sorted, so `format` is not in any fixed prefix. This is the case byte-sniffing
  // misses and the reason resolution parses.
  () => resolveFormat(JSON.stringify({ credit: 'x', zzz: 1, format: FORMAT, id: 'a' }))?.format === FORMAT,
  () => resolveFormat(JSON.stringify({ credit: 'x', zzz: 1, id: 'a' }))?.format === FORMAT);

check('resolveFormat rejects invalid JSON, arrays and objects with no format',
  () => resolveFormat('{not json') === null && resolveFormat('[1,2,3]') === null
    && resolveFormat('{"id":"a"}') === null,
  () => resolveFormat(JSON.stringify({ format: FORMAT })) === null);

/* ------------------------------------------------------------------ report */

if (selfTest) {
  // The check on the checker: a pair that asserts nothing must be named as vacuous, and a
  // check with no control at all must be named too.
  check('DELIBERATELY VACUOUS', () => true, () => true);
  check('DELIBERATELY UNCONTROLLED', () => true);
  const named = results.filter((r) => r.name.startsWith('DELIBERATELY'));
  const vacuous = named.find((r) => r.name.endsWith('VACUOUS'));
  const uncontrolled = named.find((r) => r.name.endsWith('UNCONTROLLED'));
  if (!vacuous?.problem.includes('VACUOUS')) {
    console.error('--self-test FAILED: a vacuous check was not reported as vacuous.');
    process.exit(1);
  }
  if (!uncontrolled?.problem.includes('no negative control')) {
    console.error('--self-test FAILED: a check with no control was not reported.');
    process.exit(1);
  }
  const real = results.filter((r) => !r.name.startsWith('DELIBERATELY'));
  console.log(
    `--self-test: the harness named both planted checks. `
    + `${real.length} real problem(s) in the rest of the suite.`,
  );
  for (const r of real) console.error(`  - ${r.name} — ${r.problem}`);
  process.exit(real.length ? 1 : 0);
}

if (results.length) {
  console.error(`FAIL: ${results.length} problem(s)`);
  for (const r of results) console.error(`  - ${r.name} — ${r.problem}`);
  process.exit(1);
}
console.log('PASS: every check held and every negative control failed, as it must.');
