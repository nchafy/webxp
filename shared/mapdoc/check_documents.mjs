/* Validate every shipped map document, and its data, without a browser.
 *
 *   node shared/mapdoc/check_documents.mjs
 *   node shared/mapdoc/check_documents.mjs --self-test
 *
 * Separate from `check.mjs` because that one checks the format's logic against fixtures and
 * this one checks the real files on disk. A passing format and a broken document are different
 * failures.
 *
 * Every assertion about a document is paired with a mutation of that same document which must
 * be rejected, and both run every time. The first version of this file took `--prove-failure`
 * and implemented it as `ok = !ok`, which is tautological — it succeeded exactly when the
 * normal run succeeded — while its header claimed it "breaks each document in memory, one way
 * per run". It did not. `--self-test` now plants a known-bad document and requires this file to
 * reject it.
 */

import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname, resolve as resolvePath } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  validate, applyJoin, checkRequire, interpolate, resolve, layerToMapLibre,
} from './mapdoc.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const docsDir = resolvePath(here, '../../apps/mapview/documents');
const selfTest = process.argv.includes('--self-test');

const problems = [];
let checks = 0;

function assert(name, condition, detail = '') {
  checks += 1;
  if (condition !== true) problems.push(`${name}${detail ? ` — ${detail}` : ''}`);
}

/** Read a document's data file, resolved against the document. */
const dataAt = (docPath, rel) => JSON.parse(readFileSync(resolvePath(dirname(docPath), rel), 'utf8'));

function checkDocument(name, path, raw) {
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (error) {
    problems.push(`${name}: not JSON — ${error.message}`);
    return;
  }

  const { ok, errors } = validate(doc);
  assert(`${name} validates`, ok, errors.join('; '));
  if (!ok) return;

  // Four independent mutations, each of which must be rejected. These are the negative
  // controls: without them, a validator that returned `{ok:true}` unconditionally would pass
  // the assertion above. Each breaks a different rule, so one of them passing is a real hole.
  for (const [what, mutate, phrase] of [
    ['a layer naming a missing source', (d) => { d.layers[0].source = 'gone'; }, 'is not declared'],
    ['an unknown top-level key', (d) => { d.nonsense = 1; }, 'unknown key'],
    ['an unknown nested layer key', (d) => { d.layers[0].pain = {}; }, 'unknown key'],
    ['a duplicate layer id', (d) => { d.layers.push({ ...d.layers[0] }); }, 'duplicate layer id'],
  ]) {
    const mutated = JSON.parse(raw);
    mutate(mutated);
    const result = validate(mutated);
    assert(
      `${name} is rejected when it has ${what}`,
      result.ok === false && result.errors.some((e) => e.includes(phrase)),
      JSON.stringify(result.errors),
    );
  }

  for (const [id, source] of Object.entries(doc.sources)) {
    let collection;
    try {
      collection = dataAt(path, source.data);
    } catch (error) {
      assert(`${name}: source "${id}" data loads`, false, error.message);
      continue;
    }
    assert(`${name}: source "${id}" has features`, Array.isArray(collection.features));
    if (!Array.isArray(collection.features)) continue;
    // A source that loaded but is empty draws nothing. Asserted here rather than only inside
    // the join branch, which is where the first version put the only non-empty check.
    assert(`${name}: source "${id}" is not empty`, collection.features.length > 0);

    const required = checkRequire(collection, source.require, id);
    assert(`${name}: source "${id}" satisfies its require clause`, required === null, required || '');

    if (source.require) {
      // The control for Rule 8: relabel one feature as the land boundary and the clause must
      // fail. This is the defect the rule exists for — the backend falls back to the land set
      // and labels it, so the filename proves nothing.
      const faked = {
        features: collection.features.map((f, i) => (i === 0
          ? { ...f, properties: { ...f.properties, [source.require.property]: 'land' } }
          : f)),
      };
      assert(`${name}: source "${id}" require clause rejects a land-boundary feature`,
        checkRequire(faked, source.require, id) !== null);
      // And it must reject an empty file, which is the other way Rule 8 was defeated.
      assert(`${name}: source "${id}" require clause rejects an empty feature list`,
        checkRequire({ features: [] }, source.require, id) !== null);
    }

    if (!source.join) continue;

    let side;
    try {
      side = dataAt(path, source.join.from);
    } catch (error) {
      assert(`${name}: source "${id}" join side loads`, false, error.message);
      continue;
    }

    let joined;
    try {
      joined = applyJoin(collection, { ...source, join: { ...source.join, side } });
    } catch (error) {
      assert(`${name}: source "${id}" join runs`, false, error.message);
      continue;
    }

    assert(`${name}: source "${id}" joins every feature`,
      joined.missed.length === 0, `missed ${joined.missed.join(', ')}`);
    assert(`${name}: source "${id}" join side is clean`,
      joined.problems.length === 0, joined.problems.join('; '));
    assert(`${name}: source "${id}" join is not empty`, joined.features.length > 0);
    // Guard, because the first version indexed `[0]` unconditionally right after recording
    // the emptiness as a failure, and exited on a TypeError instead of its own report.
    if (!joined.features.length) continue;

    // Every field the join names must land on at least one feature. A typo is otherwise
    // invisible: the join succeeds and the panel reads an em dash.
    for (const field of source.join.fields || []) {
      assert(`${name}: join field "${field}" resolves on at least one feature`,
        joined.features.some((f) => f.properties[field] !== undefined));
    }

    // Every select row must render with no literal brace left behind, for a feature that has
    // the field and for one that does not.
    const sample = joined.features[0].properties;
    const bare = { ...collection.features[0].properties };
    for (const scope of [sample, bare]) {
      for (const sel of doc.select || []) {
        assert(`${name}: select title renders`, !interpolate(sel.title, scope).includes('{'));
        for (const grp of sel.groups || []) {
          for (const row of grp.rows) {
            const rendered = row.map((cell) => interpolate(resolve(cell, { state: scope }), scope));
            assert(`${name}: select row "${rendered[0]}" renders`,
              !String(rendered[1]).includes('{'), String(rendered[1]));
          }
        }
      }
    }
  }

  // Every layer must build for both settings of every boolean state key, and for a selection
  // present and absent. This is what catches a `$state` reference that resolves one way only.
  const booleans = Object.entries(doc.state || {})
    .filter(([, d]) => d.kind === 'boolean').map(([k]) => k);
  const features = Object.entries(doc.state || {})
    .filter(([, d]) => d.kind === 'feature').map(([k]) => k);

  for (const flag of [false, true]) {
    for (const selected of [null, { district_id: 1 }]) {
      const state = {};
      for (const key of booleans) state[key] = flag;
      for (const key of features) state[key] = selected;
      for (const layer of doc.layers) {
        let built;
        try {
          built = layerToMapLibre(layer, {
            classes: doc.classes, state, ctx: { beforeId: 'places', basemap: 'simple' },
          });
        } catch (error) {
          assert(`${name}: layer "${layer.id}" builds (flag=${flag}, selected=${Boolean(selected)})`,
            false, error.message);
          continue;
        }
        const at = `${name}: layer "${layer.id}" (flag=${flag}, selected=${Boolean(selected)})`;
        assert(`${at} builds`, built.layer.id === layer.id);
        // `visibility` is constant-only in MapLibre; a substituted boolean is a style it
        // rejects, which is the defect `when` exists to prevent.
        const visibility = built.layer.layout?.visibility;
        assert(`${at} has a literal visibility`,
          visibility === undefined || visibility === 'visible' || visibility === 'none',
          JSON.stringify(visibility));
        const serialized = JSON.stringify(built.layer);
        assert(`${at} carries no unresolved $ref`, !serialized.includes('"$'), serialized.slice(0, 120));
        assert(`${at} carries no null-ish paint value`,
          !Object.values(built.layer.paint || {}).includes(undefined));
      }
    }
  }
}

const names = readdirSync(docsDir).filter((n) => n.endsWith('.map'));
if (!names.length) {
  console.error(`no .map documents in ${docsDir}`);
  process.exit(1);
}
for (const name of names) checkDocument(name, join(docsDir, name), readFileSync(join(docsDir, name), 'utf8'));

if (selfTest) {
  // Plant a document that is wrong in four ways and require this file to reject it. The
  // fixture is the one the browser check also uses, so the two agree about what "broken"
  // means.
  const fixture = resolvePath(here, '../../apps/mapview/fixture/broken.map');
  const before = problems.length;
  checkDocument('broken.map', fixture, readFileSync(fixture, 'utf8'));
  const caught = problems.length - before;
  if (!caught) {
    console.error('--self-test FAILED: the planted broken document was not rejected.');
    process.exit(1);
  }
  const real = problems.slice(0, before);
  console.log(
    `--self-test: the planted broken document was rejected (${caught} problem(s)). `
    + `${real.length} real problem(s) in the shipped documents.`,
  );
  for (const line of real) console.error(`  - ${line}`);
  process.exit(real.length ? 1 : 0);
}

if (problems.length) {
  console.error(`FAIL: ${problems.length} of ${checks}`);
  for (const line of problems) console.error(`  - ${line}`);
  process.exit(1);
}
console.log(`PASS: ${checks} assertions over ${names.length} document(s): ${names.join(', ')}`);
