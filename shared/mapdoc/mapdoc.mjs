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
  'format', 'id', 'name', 'window', 'styles', 'view', 'state',
  'sources', 'classes', 'layers', 'legends', 'select', 'hooks', 'credit',
]);

const STATE_KINDS = new Set(['boolean', 'number', 'enum', 'point', 'feature']);

const WINDOW_KEYS = new Set(['width', 'height', 'status']);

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

  // `singleton` is the one key a reader is most likely to reach for, and it cannot work: in
  // webxp `singleton` is a program key checked against the window's `programId`, and one
  // generic handler is one program. A singleton handler would refuse the second document.
  if (doc.window && 'singleton' in doc.window) {
    fail('window.singleton is not supported: the handler is one program for every document');
  }
  if (doc.window) {
    for (const key of Object.keys(doc.window)) {
      if (!WINDOW_KEYS.has(key)) fail(`unknown window key "${key}"`);
    }
  }

  if (doc.view?.basemap !== undefined && !BASEMAP_NAMES.has(doc.view.basemap)) {
    fail(`view.basemap must be one of ${[...BASEMAP_NAMES].join(', ')}`);
  }

  const stateKeys = new Set(Object.keys(doc.state || {}));
  for (const [key, decl] of Object.entries(doc.state || {})) {
    if (!decl || typeof decl !== 'object') fail(`state.${key} must be an object`);
    else if (!STATE_KINDS.has(decl.kind)) {
      fail(`state.${key}.kind must be one of ${[...STATE_KINDS].join(', ')}`);
    }
  }

  const sourceIds = new Set(Object.keys(doc.sources || {}));
  if (!sourceIds.size) fail('a document must declare at least one source');
  for (const [id, src] of Object.entries(doc.sources || {})) {
    if (src?.type !== 'geojson') fail(`source "${id}": only type "geojson" is implemented`);
    if (typeof src?.data !== 'string') fail(`source "${id}": data must be a path`);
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
    if (typeof layer?.id !== 'string' || !layer.id) fail(`${at}: id must be a non-empty string`);
    else if (layerIds.has(layer.id)) fail(`${at}: duplicate layer id`);
    else layerIds.add(layer.id);
    if (typeof layer?.type !== 'string') fail(`${at}: type must be a string`);
    if (!sourceIds.has(layer?.source)) fail(`${at}: source "${layer?.source}" is not declared`);
    if (layer?.class !== undefined && !(doc.classes || {})[layer.class]) {
      fail(`${at}: class "${layer.class}" is not declared`);
    }
  }

  for (const [i, sel] of (doc.select || []).entries()) {
    const at = `select[${i}]`;
    if (!layerIds.has(sel?.layer)) fail(`${at}: layer "${sel?.layer}" is not declared`);
    if (sel?.writes !== undefined && !stateKeys.has(sel.writes)) {
      fail(`${at}: writes "${sel.writes}" is not a declared state key`);
    }
    for (const [g, grp] of (sel?.groups || []).entries()) {
      // Not cosmetic. `src/widgets.mjs`'s `group` only renders a table when `columns` is an
      // array; without it every row reaches `fillCell`, which reads an array cell as
      // [text, href] and renders the label as a link to the value.
      if (!Array.isArray(grp?.columns)) {
        fail(`${at}.groups[${g}]: columns is required, or every row renders as a link`);
      }
    }
  }

  for (const [i, legend] of (doc.legends || []).entries()) {
    const legendClass = legend?.class;
    if (legendClass !== undefined && !(doc.classes || {})[legendClass]) {
      fail(`legends[${i}]: class "${legendClass}" is not declared`);
    }
    if (legendClass === undefined && !Array.isArray(legend?.rows)) {
      fail(`legends[${i}]: needs rows, or a class to derive them from`);
    }
  }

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
      const key = node.when.startsWith('$state.') ? node.when.slice('$state.'.length) : node.when;
      const truthy = Boolean(dotted(scope.state, key));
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
export function layerToMapLibre(layer, { classes = {}, state, ctx }) {
  const { id, type, source, beforeId, class: className, paint = {}, layout = {}, filter } = layer;
  let basePaint = paint;
  let baseLayout = layout;

  if (className) {
    const expanded = expandClass(classes[className]);
    const fromClass = {};
    if (type === 'line') {
      fromClass['line-color'] = expanded.colour;
      if (expanded.width) fromClass['line-width'] = expanded.width;
    } else if (type === 'fill') {
      fromClass['fill-color'] = expanded.colour;
    } else if (type === 'circle') {
      fromClass['circle-color'] = expanded.colour;
    }
    basePaint = { ...fromClass, ...paint };
  }

  const out = {
    id,
    type,
    source,
    paint: resolve(basePaint, { state, ctx }),
    layout: resolve(baseLayout, { state, ctx }),
  };
  if (filter !== undefined) out.filter = resolve(filter, { state, ctx });
  return { layer: out, beforeId: beforeId === undefined ? undefined : resolve(beforeId, { state, ctx }) };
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
  if (path in obj) return obj[path];
  let cursor = obj;
  for (const part of path.split('.')) {
    if (!cursor || typeof cursor !== 'object') return undefined;
    cursor = cursor[part];
  }
  return cursor;
}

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
  if (!join) return { features: collection.features, missed: [] };

  const side = join.at ? dotted(join.side, join.at) : join.side;
  if (!Array.isArray(side)) {
    throw new Error(`join: ${join.from}${join.at ? ` at "${join.at}"` : ''} is not an array`);
  }
  const index = new Map(side.map((row) => [row[join.on], row]));

  const features = [];
  const missed = [];
  for (const feature of collection.features) {
    const key = feature.properties?.[featureId];
    const row = index.get(key);
    if (row === undefined) {
      missed.push(key);
      continue;
    }
    const properties = { ...feature.properties };
    for (const field of join.fields || []) properties[field] = dotted(row, field);
    features.push({ ...feature, properties });
  }
  return { features, missed };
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
  const wrong = new Set();
  for (const feature of collection.features) {
    const value = feature.properties?.[property];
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
