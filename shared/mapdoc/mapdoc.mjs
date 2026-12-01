/* A map document, and the pure transforms that turn one into MapLibre input.
 *
 * Nothing here touches the DOM, the network or a map. That is the point: the whole of a
 * document's meaning is computable from the document plus its data, so it can be checked
 * without a browser. `view.mjs` is the half that has side effects.
 *
 * The format is specified in `../../../web-os/docs/designs/map-packages.md`. This is the
 * reference implementation of it, which `web-os` adopts at its M7/M8. It is special-cased
 * here deliberately — webxp has a working map stack and web-os has no runtime yet — and the
 * special case is meant to be deleted, not grown. Same trade as web-os's own M4a.
 */

/** The magic string a document is resolved by. Not an extension — see `resolveFormat`. */
export const FORMAT = 'web-os.map/1';

//: Every key a document may carry. Unknown keys are an error rather than ignored, matching
//: `src/apps.mjs`'s app-spec rule: a typo that is silently dropped is a feature that
//: silently does not work.
const DOC_KEYS = new Set([
  'format', 'id', 'name', 'view', 'state',
  'sources', 'classes', 'layers', 'legends', 'select', 'credit',
]);

const STATE_KINDS = new Set(['boolean', 'number', 'enum', 'point', 'feature']);

//: Unknown keys are rejected at every level, not only the top. The first version checked the
//: document and `window` and nothing else, so `view: {center, zoom}` — which is how
//: `createBaseMap`'s own options are spelled — validated and was discarded, opening every such
//: map in the mid-Atlantic at zoom 2. A typo that is silently dropped is a feature that
//: silently does not work, which is the rule `DOC_KEYS` was added for in the first place.
const NESTED_KEYS = {
  view: new Set(['basemap', 'tilt', 'camera', 'hint']),
  'view.camera': new Set(['center', 'zoom', 'bounds']),
  state: new Set(['kind', 'initial', 'control']),
  sources: new Set(['type', 'data', 'featureId', 'require', 'join', 'optional']),
  'sources.require': new Set(['property', 'equals']),
  'sources.join': new Set(['from', 'at', 'on', 'fields', 'side']),
  layers: new Set([
    'id', 'type', 'source', 'beforeId', 'class', 'paint', 'layout', 'filter',
    'minzoom', 'maxzoom',
  ]),
  legends: new Set(['title', 'rows', 'class', 'when']),
  select: new Set(['layer', 'writes', 'title', 'groups', 'foot', 'when']),
  'select.groups': new Set(['heading', 'columns', 'rows']),
  classes: new Set(['property', 'breaks', 'colours', 'widths', 'labels']),
};

/** Report any key of `obj` that `NESTED_KEYS[at]` does not allow. */
function unknownKeys(obj, at, where, fail) {
  const allowed = NESTED_KEYS[at];
  if (!allowed || !obj || typeof obj !== 'object') return;
  for (const key of Object.keys(obj)) {
    if (!allowed.has(key)) fail(`${where}: unknown key "${key}"`);
  }
}

//: The three presets `shared/map/basemap.mjs` exports. A document naming anything else is
//: rejected at load rather than falling back, because a silent fallback to `simple` looks
//: like a map that ignored its own document.
const BASEMAP_NAMES = new Set(['simple', 'satellite', 'geography']);


/* ---------------------------------------------------------------- validation */

/**
 * Check a document against the format.
 *
 * @param {object} doc
 * @returns {{ok: boolean, errors: string[]}} Every problem, not just the first: a document
 *   with four mistakes should take one round trip to fix, not four.
 */
export function validate(doc) {
  const errors = [];
  const fail = (msg) => errors.push(msg);

  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, errors: ['document is not an object'] };
  }
  if (doc.format !== FORMAT) fail(`format must be "${FORMAT}", got ${JSON.stringify(doc.format)}`);
  if (typeof doc.id !== 'string' || !doc.id) fail('id must be a non-empty string');
  if (typeof doc.name !== 'string' || !doc.name) fail('name must be a non-empty string');

  for (const key of Object.keys(doc)) {
    if (!DOC_KEYS.has(key)) fail(`unknown key "${key}"`);
  }

  // A document cannot size its own window, so saying so is better than accepting the key and
  // discarding it. An app spec is static and read once at startup to build the Start menu;
  // `XPWindow` has `moveTo` and no resize, so there is nothing to apply a document's numbers
  // to. `singleton` is the same story for a different reason: it is a program key checked
  // against a window's `programId`, and one generic handler is one program — a singleton
  // handler would focus the open map and discard the new document's path.
  if (doc.window !== undefined) {
    fail(
      'window is not supported in a document: the handler\'s app spec owns the window size, '
      + 'and singleton cannot work for one handler serving every document',
    );
  }
  // Likewise `styles`: the app loader links an app's stylesheets from its spec, and adding a
  // second loader here would be a second mechanism for one job.
  if (doc.styles !== undefined) {
    fail('styles is not supported in a document: the handler\'s app spec owns its stylesheets');
  }

  // Declared and never read. Rejected rather than accepted-and-ignored, which is what the
  // first version did: a document could name a hooks module and silently get nothing.
  if (doc.hooks !== undefined) {
    fail('hooks are specified but not implemented by this generator; remove the key');
  }

  unknownKeys(doc.view, 'view', 'view', fail);
  unknownKeys(doc.view?.camera, 'view.camera', 'view.camera', fail);
  if (doc.view?.basemap !== undefined && !BASEMAP_NAMES.has(doc.view.basemap)) {
    fail(`view.basemap must be one of ${[...BASEMAP_NAMES].join(', ')}`);
  }
  if (doc.styles !== undefined && !Array.isArray(doc.styles)) fail('styles must be an array');

  const stateKeys = new Set(Object.keys(doc.state || {}));
  for (const [key, decl] of Object.entries(doc.state || {})) {
    if (!decl || typeof decl !== 'object') {
      fail(`state.${key} must be an object`);
      continue;
    }
    unknownKeys(decl, 'state', `state.${key}`, fail);
    if (!STATE_KINDS.has(decl.kind)) {
      fail(`state.${key}.kind must be one of ${[...STATE_KINDS].join(', ')}`);
    }
    // Only a boolean gets a control, because a control is a toggle and a toggle negates. A
    // `number` key with a label validated, and one click replaced 0.5 with `false`, which
    // then reached `setPaintProperty` and produced a map error.
    if (typeof decl.control === 'string' && decl.kind !== 'boolean') {
      fail(`state.${key}: only a boolean may declare a control, this is a ${decl.kind}`);
    }
  }

  const sourceIds = new Set(Object.keys(doc.sources || {}));
  if (!sourceIds.size) fail('a document must declare at least one source');
  for (const [id, src] of Object.entries(doc.sources || {})) {
    unknownKeys(src, 'sources', `source "${id}"`, fail);
    unknownKeys(src?.require, 'sources.require', `source "${id}".require`, fail);
    unknownKeys(src?.join, 'sources.join', `source "${id}".join`, fail);
    if (src?.type !== 'geojson') fail(`source "${id}": only type "geojson" is implemented`);
    if (typeof src?.data !== 'string') fail(`source "${id}": data must be a path`);
    if (src?.require && typeof src.require.property !== 'string') {
      fail(`source "${id}": require.property must be a field name`);
    }
    if (src?.join && typeof src.join.from !== 'string') {
      fail(`source "${id}": join.from must be a path`);
    }
    if (src?.join && typeof src.join.on !== 'string') {
      fail(`source "${id}": join.on must be a field name`);
    }
    if (src?.join && !src.featureId) {
      fail(`source "${id}": a join needs featureId, to know which property is the key`);
    }
  }

  if (!Array.isArray(doc.layers) || !doc.layers.length) fail('layers must be a non-empty array');
  const layerIds = new Set();
  for (const [i, layer] of (doc.layers || []).entries()) {
    const at = layer?.id ? `layer "${layer.id}"` : `layers[${i}]`;
    unknownKeys(layer, 'layers', at, fail);
    if (typeof layer?.id !== 'string' || !layer.id) fail(`${at}: id must be a non-empty string`);
    else if (layerIds.has(layer.id)) fail(`${at}: duplicate layer id`);
    else layerIds.add(layer.id);
    if (typeof layer?.type !== 'string') fail(`${at}: type must be a string`);
    // `background` paints the whole viewport and takes no source; MapLibre rejects one on it.
    // Without this exemption a dimming layer — which the one complex map in this repo uses —
    // could not be declared at all.
    if (layer?.type !== 'background' && !sourceIds.has(layer?.source)) {
      fail(`${at}: source "${layer?.source}" is not declared`);
    }
    if (layer?.type === 'background' && layer.source !== undefined) {
      fail(`${at}: a background layer takes no source`);
    }
    if (layer?.class !== undefined && !(doc.classes || {})[layer.class]) {
      fail(`${at}: class "${layer.class}" is not declared`);
    }
  }

  for (const [name, spec] of Object.entries(doc.classes || {})) {
    unknownKeys(spec, 'classes', `class "${name}"`, fail);
    // Expanded here so a malformed class is a document error rather than a throw during draw.
    try {
      expandClass(spec);
    } catch (error) {
      fail(`class "${name}": ${error.message}`);
    }
  }

  for (const [i, sel] of (doc.select || []).entries()) {
    const at = `select[${i}]`;
    unknownKeys(sel, 'select', at, fail);
    if (!layerIds.has(sel?.layer)) fail(`${at}: layer "${sel?.layer}" is not declared`);
    if (sel?.writes !== undefined && !stateKeys.has(sel.writes)) {
      fail(`${at}: writes "${sel.writes}" is not a declared state key`);
    }
    for (const [g, grp] of (sel?.groups || []).entries()) {
      unknownKeys(grp, 'select.groups', `${at}.groups[${g}]`, fail);
      // Not cosmetic. `src/widgets.mjs`'s `group` only renders a table when `columns` is an
      // array; without it every row reaches `fillCell`, which reads an array cell as
      // [text, href] and renders the label as a link to the value.
      if (!Array.isArray(grp?.columns)) {
        fail(`${at}.groups[${g}]: columns is required, or every row renders as a link`);
      }
    }
  }

  for (const [i, legend] of (doc.legends || []).entries()) {
    unknownKeys(legend, 'legends', `legends[${i}]`, fail);
    const legendClass = legend?.class;
    if (legendClass !== undefined && !(doc.classes || {})[legendClass]) {
      fail(`legends[${i}]: class "${legendClass}" is not declared`);
    }
    if (legendClass === undefined && !Array.isArray(legend?.rows)) {
      fail(`legends[${i}]: needs rows, or a class to derive them from`);
    }
  }

  // A gate reads view state or the render context. A bare field name is legitimate in a select
  // *row*, where the scope is the clicked feature, and meaningless in a gate — where it
  // resolved to the string of its own name, which is truthy, so the gate was permanently open.
  const gate = (value, where) => {
    if (value === undefined) return;
    if (typeof value !== 'string') {
      fail(`${where}: a gate must be a "$state.x" or "$ctx.y" reference`);
      return;
    }
    if (value.startsWith('$ctx.')) return;
    const key = value.replace(/^\$state\./, '').split('.')[0];
    if (!value.startsWith('$state.')) {
      fail(`${where}: write "$state.${value}", not a bare field name — a gate reads view state`);
    } else if (!stateKeys.has(key)) {
      fail(`${where}: $state.${key} is not a declared state key`);
    }
  };
  for (const [i, legend] of (doc.legends || []).entries()) gate(legend?.when, `legends[${i}].when`);
  for (const [i, sel] of (doc.select || []).entries()) gate(sel?.when, `select[${i}].when`);

  // Every `$state.x` reference must name a declared key, wherever it appears. A typo here is
  // the failure this check exists for: it resolves to undefined and the layer silently
  // renders with a missing paint value.
  for (const ref of collectStateRefs(doc)) {
    if (!stateKeys.has(ref)) fail(`$state.${ref} is not a declared state key`);
  }

  return { ok: errors.length === 0, errors };
}

/** Every state key named by a `$state.x` string or a `when` anywhere in the document. */
function collectStateRefs(doc) {
  const found = new Set();
  const walk = (node) => {
    if (typeof node === 'string') {
      // Only the first segment is the declared key. `$state.picked.district_id` reads into a
      // `feature`-kind value, so validating the whole path against the state table would
      // reject a reference that is correct.
      if (node.startsWith('$state.')) found.add(node.slice('$state.'.length).split('.')[0]);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        // A `when` in a select row reads a feature property, not state. Only a `$`-prefixed
        // one is a state reference.
        if (key === 'when' && typeof value === 'string' && !value.startsWith('$state.')) continue;
        walk(value);
      }
    }
  };
  // `select` reads feature properties, so its `{field}` templates are not state refs. Its
  // `when` gates are, and those are caught by the walk above via the `$state.` prefix.
  walk({ layers: doc.layers, legends: doc.legends, select: doc.select });
  return found;
}


/* ------------------------------------------------------------------- classes */

/**
 * Turn a `classes` entry into the MapLibre `step` expressions and legend rows it implies.
 *
 * One declaration, two outputs, derived rather than written twice. `apps/day-02-lines` has
 * the same rule in hand-written form and says why: the colour, the width and the legend
 * "cannot disagree about where a class starts". With literals in two places, moving a break
 * edge in the paint leaves the legend reading the old range and nothing can catch it.
 *
 * @param {{property: string, breaks: number[], colours: string[], widths?: number[],
 *          labels?: 'percent'|'plain'}} spec
 */
export function expandClass(spec) {
  const { property, breaks, colours, widths, labels = 'plain' } = spec;
  // At least one break. `["step", input, default]` is three arguments and the vendored
  // MapLibre rejects it with "Expected at least 4 arguments", so a zero-break class threw out
  // of `addLayer` into the overlay's error line — and its legend read "under null".
  if (!Array.isArray(breaks) || !breaks.length) {
    throw new Error(`class on "${property}": needs at least one break`);
  }
  for (const [i, edge] of breaks.entries()) {
    if (typeof edge !== 'number' || Number.isNaN(edge)) {
      throw new Error(`class on "${property}": break ${i} is not a number`);
    }
    if (i && edge <= breaks[i - 1]) {
      throw new Error(`class on "${property}": breaks must ascend, ${edge} follows ${breaks[i - 1]}`);
    }
  }
  if (colours.length !== breaks.length + 1) {
    throw new Error(
      `class on "${property}": ${breaks.length} breaks need ${breaks.length + 1} colours, got ${colours.length}`,
    );
  }
  if (widths && widths.length !== colours.length) {
    throw new Error(`class on "${property}": widths must match colours (${colours.length})`);
  }

  const step = (values) => {
    const expr = ['step', ['get', property], values[0]];
    breaks.forEach((edge, i) => expr.push(edge, values[i + 1]));
    return expr;
  };

  const unit = labels === 'percent' ? '%' : '';
  const rows = colours.map((colour, i) => {
    const lo = i === 0 ? null : breaks[i - 1];
    const hi = i < breaks.length ? breaks[i] : null;
    let label;
    if (lo === null) label = `under ${hi}${unit}`;
    else if (hi === null) label = `${lo}${unit} and over`;
    else label = `${lo}${unit} to ${hi}${unit}`;
    return { swatch: colour, width: widths ? widths[i] : undefined, label };
  });

  return { colour: step(colours), width: widths ? step(widths) : undefined, rows };
}


/* -------------------------------------------------------------- substitution */

/**
 * Resolve `$state.x`, `$ctx.y` and `{when, true, false}` through a value tree.
 *
 * Two forms exist because MapLibre has two kinds of slot. `$state.x` yields the raw value and
 * belongs in an expression position. `{when}` yields one of two literals and is the only
 * thing that works for a constant-only property: `layout.visibility` rejects expressions, so
 * substituting a boolean there produces a style MapLibre refuses, and the overlay degrades to
 * an error line rather than a map.
 *
 * @param {*} node
 * @param {{state: object, ctx: object}} scope
 */
export function resolve(node, scope) {
  if (typeof node === 'string') {
    // Dotted, so a `feature`-kind state key is reachable: `$state.picked.district_id` is how a
    // document highlights what the reader selected. A missing hop yields undefined, which
    // `when` is the way to guard against — see the worked case in the NYC document.
    if (node.startsWith('$state.')) return dotted(scope.state, node.slice('$state.'.length));
    if (node.startsWith('$ctx.')) return dotted(scope.ctx, node.slice('$ctx.'.length));
    return node;
  }
  if (Array.isArray(node)) return node.map((item) => resolve(item, scope));
  if (node && typeof node === 'object') {
    if (typeof node.when === 'string') {
      // Both branches must exist. A `when` with only `true` resolved to undefined on the
      // other setting, and that undefined was then handed to `addLayer` as a filter or to
      // `setPaintProperty` as a value — a silently wrong style rather than an error.
      if (!own(node, 'true') || !own(node, 'false')) {
        throw new Error(`when "${node.when}": needs both a true and a false branch`);
      }
      // `$ctx.` reads the render context, not state. Without this the key was looked up in
      // state under its literal name, resolved to undefined, and the gate was permanently
      // stuck on its false branch — which is how "paint differently over imagery" silently
      // stopped working.
      const truthy = node.when.startsWith('$ctx.')
        ? Boolean(dotted(scope.ctx, node.when.slice('$ctx.'.length)))
        : Boolean(dotted(scope.state, node.when.replace(/^\$state\./, '')));
      return resolve(truthy ? node.true : node.false, scope);
    }
    const out = {};
    for (const [key, value] of Object.entries(node)) out[key] = resolve(value, scope);
    return out;
  }
  return node;
}

/**
 * Build the MapLibre layer object for one document layer.
 *
 * `class` is expanded first, so a layer may name a class and still override one of its paint
 * keys — the class supplies the default, the layer wins.
 */
//: Which paint keys a class drives, per layer type. A type absent here cannot carry a class:
//: the first version silently dropped the class for `symbol` and `fill-extrusion`, so the
//: layer drew in MapLibre's defaults while a legend derived from the same class showed the
//: colours — one declaration with two outputs disagreeing, which is the defect `expandClass`
//: exists to prevent.
const CLASS_PAINT = {
  line: { colour: 'line-color', width: 'line-width' },
  fill: { colour: 'fill-color' },
  circle: { colour: 'circle-color' },
};

export function layerToMapLibre(layer, { classes = {}, state, ctx }) {
  const {
    id, type, source, beforeId, class: className,
    paint = {}, layout = {}, filter, minzoom, maxzoom,
  } = layer;
  let basePaint = paint;

  if (className) {
    const mapping = CLASS_PAINT[type];
    if (!mapping) {
      throw new Error(
        `layer "${id}": a class cannot drive a "${type}" layer `
        + `(classes drive ${Object.keys(CLASS_PAINT).join(', ')})`,
      );
    }
    const expanded = expandClass(classes[className]);
    const fromClass = { [mapping.colour]: expanded.colour };
    if (mapping.width && expanded.width) fromClass[mapping.width] = expanded.width;
    basePaint = { ...fromClass, ...paint };
  }

  const out = {
    id,
    type,
    source,
    paint: resolve(basePaint, { state, ctx }),
    layout: resolve(layout, { state, ctx }),
  };
  // Carried rather than dropped. A layer declaring `minzoom: 12` validated and then drew at
  // every zoom, because the built object was a fixed five keys.
  if (minzoom !== undefined) out.minzoom = minzoom;
  if (maxzoom !== undefined) out.maxzoom = maxzoom;
  // `background` has no source, and MapLibre rejects one on it.
  if (type === 'background') delete out.source;
  if (filter !== undefined) {
    const resolved = resolve(filter, { state, ctx });
    // Resolving to undefined means a `when` lost a branch. Emitting the key with undefined
    // hands MapLibre a filterless layer that looks filtered.
    if (resolved === undefined) throw new Error(`layer "${id}": filter resolved to undefined`);
    out.filter = resolved;
  }
  for (const [key, value] of Object.entries(out.paint)) {
    if (value === undefined) throw new Error(`layer "${id}": paint "${key}" resolved to undefined`);
  }
  return {
    layer: out,
    beforeId: beforeId === undefined ? undefined : resolve(beforeId, { state, ctx }),
  };
}


/* -------------------------------------------------------------------- joining */

/**
 * Resolve a field reference against an object, by literal key first and then by traversal.
 *
 * Both orders are needed and the literal has to win. `applyJoin` writes a joined field under
 * its dotted name — `properties["current_member.name"]` — because GeoJSON properties are flat
 * and MapLibre's `["get", …]` cannot traverse. But a side document's own rows *are* nested, so
 * the join reads `current_member.name` by traversal from the row. One function serves both
 * directions; two functions would be the same fact with two renderers, and the flat case would
 * silently resolve to undefined in whichever one forgot it.
 */
export function dotted(obj, path) {
  if (!obj || typeof obj !== 'object') return undefined;
  // `hasOwnProperty`, not `in`: `in` walks the prototype chain, so `{constructor}` in a panel
  // row returned `function Object() { … }` instead of the em dash for absent data, and
  // `$state.toString` resolved to a function. Feature properties are untrusted data.
  if (own(obj, path)) return obj[path];
  let cursor = obj;
  for (const part of path.split('.')) {
    if (!cursor || typeof cursor !== 'object' || !own(cursor, part)) return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

const own = (obj, key) => Object.prototype.hasOwnProperty.call(obj, key);

/**
 * Copy fields from a side document onto each feature's properties.
 *
 * This exists because the civic data needs it and cannot work without it: NYC Council
 * district geometry carries exactly `district_id` and `boundary`, so styling or labelling by
 * member or vacancy requires a join. In the document it is data; left out, every civic map
 * needs a module.
 *
 * @returns {{features: object[], missed: Array<string|number>}} `missed` is the feature keys
 *   with no row in the side document. Reported, never silently dropped.
 */
export function applyJoin(collection, source) {
  const { featureId, join } = source;
  if (!join) return { features: collection.features, missed: [], problems: [] };

  const side = join.at ? dotted(join.side, join.at) : join.side;
  if (!Array.isArray(side)) {
    throw new Error(`join: ${join.from}${join.at ? ` at "${join.at}"` : ''} is not an array`);
  }

  // Three things the first version got silently wrong, all of which produced a map that
  // looked fine. Keys are read with `dotted` like the fields are — reading the key with a
  // direct index meant a dotted `on` resolved to undefined for every row and the whole map
  // came back empty. A row with no key is dropped and reported, rather than becoming an
  // `undefined`-keyed entry that any feature with no key then joined onto. And a duplicate
  // key is reported rather than letting the last row win, because "which of the two" is not
  // a question a renderer should answer by iteration order.
  const problems = [];
  const index = new Map();
  for (const [i, row] of side.entries()) {
    const key = dotted(row, join.on);
    if (key === undefined || key === null) {
      problems.push(`join ${join.from}: row ${i} has no "${join.on}"`);
      continue;
    }
    if (index.has(key)) {
      problems.push(`join ${join.from}: "${join.on}" ${JSON.stringify(key)} appears more than once`);
      continue;
    }
    index.set(key, row);
  }

  const features = [];
  const missed = [];
  for (const feature of collection.features) {
    const key = dotted(feature.properties || {}, featureId);
    if (key === undefined || key === null) {
      missed.push(null);
      continue;
    }
    const row = index.get(key);
    if (row === undefined) {
      missed.push(key);
      continue;
    }
    const properties = { ...feature.properties };
    for (const field of join.fields || []) properties[field] = dotted(row, field);
    features.push({ ...feature, properties });
  }
  return { features, missed, problems };
}

/**
 * Assert a `require` clause over loaded features.
 *
 * Rule 8 of the design, and it must read a property rather than a filename. The NYC backend
 * prefers the water-included boundary and *falls back to land* when the render ingest has not
 * run, labelling which one it returned — so the file named `districts.geo.json` can
 * legitimately contain 97,703 points of marsh island. The signal is offered; this reads it.
 *
 * @returns {string|null} The failure, or null.
 */
export function checkRequire(collection, require, sourceId) {
  if (!require) return null;
  const { property, equals } = require;
  // An empty collection must fail, not pass. The first version looped and found nothing wrong,
  // so a truncated or empty data file satisfied the clause, drew nothing, and reported the
  // require as met — which defeats the whole point of having one.
  if (!collection.features.length) {
    return `source "${sourceId}": no features, so require ${property} == `
      + `${JSON.stringify(equals)} cannot be satisfied`;
  }
  const wrong = new Set();
  for (const feature of collection.features) {
    const value = dotted(feature.properties || {}, property);
    if (value !== equals) wrong.add(String(value));
  }
  if (!wrong.size) return null;
  return `source "${sourceId}": require ${property} == ${JSON.stringify(equals)}, `
    + `but features carry ${[...wrong].map((v) => JSON.stringify(v)).join(', ')}`;
}


/* -------------------------------------------------------------- interpolation */

/**
 * Fill `{field}` and dotted `{a.b}` from a feature's properties.
 *
 * A missing field renders as an em dash rather than "undefined": a panel row that reads
 * "undefined" looks like a broken viewer, where one reading "—" looks like absent data,
 * which is what it is.
 */
export function interpolate(template, properties) {
  if (typeof template !== 'string') return template;
  return template.replace(/\{([^}]+)\}/g, (_, path) => {
    const value = dotted(properties, path.trim());
    if (value === undefined || value === null || value === '') return '—';
    return String(value);
  });
}


/* ------------------------------------------------------------------ resolution */

/**
 * Decide whether a parsed candidate is a map document, and which handler claims it.
 *
 * Parsing, not sniffing. Byte-prefix dispatch is right for an executable — web-os reads
 * `\0asm` and `#!` from the first bytes — and wrong for a structured document: JSON key order
 * is a serializer accident, and `sort_keys` moves `format` out of any fixed prefix. So a
 * document renamed `districts.txt` still resolves, which is the whole point of not keying on
 * the extension.
 *
 * @param {string} text
 * @returns {{format: string, doc: object}|null}
 */
export function resolveFormat(text) {
  let doc;
  try {
    doc = JSON.parse(text);
  } catch {
    return null;
  }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  if (typeof doc.format !== 'string') return null;
  return { format: doc.format, doc };
}
