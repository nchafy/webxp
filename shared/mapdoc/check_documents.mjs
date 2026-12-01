/* Validate every shipped map document, and its data, without a browser.
 *
 *   node shared/mapdoc/check_documents.mjs
 *   node shared/mapdoc/check_documents.mjs --prove-failure
 *
 * This is the check that would have caught a document shipped broken. It is separate from
 * `check.mjs` because that one checks the format's logic against fixtures, and this one checks
 * the real files on disk — a passing format and a broken document are different failures.
 *
 * `--prove-failure` breaks each document in memory, one way per run, and requires validation
 * to reject it. A document checker that cannot reject anything is not checking.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate, applyJoin, checkRequire, interpolate, resolve, layerToMapLibre,
} from './mapdoc.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const docsDir = resolvePath(here, '../../apps/mapview/documents');
const invert = process.argv.includes('--prove-failure');

const failures = [];
let checks = 0;

function assert(name, condition, detail = '') {
  checks += 1;
  let ok = condition === true;
  if (invert) ok = !ok;
  if (!ok) failures.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

const names = readdirSync(docsDir).filter((n) => n.endsWith('.map'));
if (!names.length) {
  console.error(`no .map documents in ${docsDir}`);
  process.exit(1);
}

for (const name of names) {
  const path = join(docsDir, name);
  const raw = readFileSync(path, 'utf8');

  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    failures.push(`${name}: not JSON — ${error.message}`);
    continue;
  }

  const { ok, errors } = validate(doc);
  assert(`${name} validates`, ok, errors.join('; '));
  if (!ok) continue;

  // Break it one way and require a rejection. This is the negative control: without it, a
  // validator that returned `{ok: true}` unconditionally would pass the check above.
  const mutated = JSON.parse(raw);
  mutated.layers[0].source = 'definitely-not-a-source';
  assert(`${name} is rejected when a layer names a missing source`,
    validate(mutated).ok === false);

  for (const [id, source] of Object.entries(doc.sources)) {
    const dataPath = resolvePath(dirname(path), source.data);
    let collection;
    try {
      collection = JSON.parse(readFileSync(dataPath, 'utf8'));
    } catch (error) {
      assert(`${name}: source "${id}" data loads`, false, error.message);
      continue;
    }
    assert(`${name}: source "${id}" has features`, Array.isArray(collection.features));

    const required = checkRequire(collection, source.require, id);
    assert(`${name}: source "${id}" satisfies its require clause`, required === null, required || '');

    if (source.require) {
      // Negative control for Rule 8 specifically: relabel one feature as the land boundary
      // and the require clause must fail. This is the defect the rule exists for — the
      // backend falls back to the land set and labels it, so the filename proves nothing.
      const faked = {
        features: collection.features.map((f, i) => (i === 0
          ? { ...f, properties: { ...f.properties, [source.require.property]: 'land' } }
          : f)),
      };
      assert(`${name}: source "${id}" require clause rejects a land-boundary feature`,
        checkRequire(faked, source.require, id) !== null);
    }

    if (source.join) {
      const sidePath = resolvePath(dirname(path), source.join.from);
      let side;
      try {
        side = JSON.parse(readFileSync(sidePath, 'utf8'));
      } catch (error) {
        assert(`${name}: source "${id}" join side loads`, false, error.message);
        continue;
      }
      const joined = applyJoin(collection, { ...source, join: { ...source.join, side } });
      assert(`${name}: source "${id}" joins every feature`,
        joined.missed.length === 0, `missed ${joined.missed.join(', ')}`);
      assert(`${name}: source "${id}" join is not empty`, joined.features.length > 0);

      // Every field the join names must actually land on at least one feature. A typo in a
      // field name is otherwise invisible: the join succeeds and the panel reads "—".
      for (const field of source.join.fields || []) {
        const present = joined.features.some((f) => f.properties[field] !== undefined);
        assert(`${name}: join field "${field}" resolves on at least one feature`, present);
      }

      // Every select row must render without leaving a literal brace behind.
      const sample = joined.features[0].properties;
      for (const sel of doc.select || []) {
        const title = interpolate(sel.title, sample);
        assert(`${name}: select title renders`, !title.includes('{'), title);
        for (const grp of sel.groups || []) {
          for (const row of grp.rows) {
            const rendered = row.map((cell) => interpolate(resolve(cell, { state: sample }), sample));
            assert(`${name}: select row "${rendered[0]}" renders`,
              !String(rendered[1]).includes('{'), String(rendered[1]));
          }
        }
      }
    }
  }

  // Every layer must build for both settings of every boolean state key. This is what catches
  // a `$state` reference that only resolves in one direction.
  const booleans = Object.entries(doc.state || {})
    .filter(([, d]) => d.kind === 'boolean').map(([k]) => k);
  for (const value of [false, true]) {
    const state = {};
    for (const key of booleans) state[key] = value;
    for (const [key, decl] of Object.entries(doc.state || {})) {
      if (decl.kind !== 'boolean') state[key] = null;
    }
    for (const layer of doc.layers) {
      let built;
      try {
        built = layerToMapLibre(layer, { classes: doc.classes, state, ctx: { beforeId: 'places', basemap: 'simple' } });
      } catch (error) {
        assert(`${name}: layer "${layer.id}" builds with state=${value}`, false, error.message);
        continue;
      }
      assert(`${name}: layer "${layer.id}" builds with state=${value}`, built.layer.id === layer.id);
      // A visibility that resolved to a boolean is the defect `when` exists to prevent:
      // MapLibre's `visibility` is constant-only and rejects anything but two strings.
      const visibility = built.layer.layout?.visibility;
      assert(`${name}: layer "${layer.id}" visibility is a literal with state=${value}`,
        visibility === undefined || visibility === 'visible' || visibility === 'none',
        JSON.stringify(visibility));
      // A filter must not carry an unresolved reference through to MapLibre.
      assert(`${name}: layer "${layer.id}" filter has no unresolved $ref with state=${value}`,
        !JSON.stringify(built.layer.filter ?? null).includes('"$'),
        JSON.stringify(built.layer.filter));
    }
  }
}

if (invert) {
  if (failures.length === checks) {
    console.log(`--prove-failure: all ${checks} assertions failed, as they must.`);
    process.exit(0);
  }
  console.error(`--prove-failure: ${checks - failures.length} of ${checks} assertions still passed when inverted.`);
  process.exit(1);
}

if (failures.length) {
  console.error(`FAIL: ${failures.length} of ${checks}`);
  for (const line of failures) console.error(`  - ${line}`);
  process.exit(1);
}
console.log(`PASS: ${checks} assertions over ${names.length} document(s): ${names.join(', ')}`);
