/* The view generator: one map document in, one live window's worth of map out.
 *
 * This is the half with side effects — fetches, DOM, a MapLibre instance. The half that can be
 * reasoned about is `mapdoc.mjs`, and everything decidable happens there first, so this file
 * is sequencing rather than logic.
 *
 * SPECIAL-CASED, DELIBERATELY. The format this implements belongs to web-os
 * (`../../../web-os/docs/designs/map-packages.md`), where a handler is reached through `spawn`,
 * a window is a file descriptor and the surface is a transferred `OffscreenCanvas`. None of
 * that exists yet — web-os's `src/` is empty until its M0 — so the reference implementation
 * lives here, on webxp's app contract, and is adopted there at its M7/M8. web-os's own M4a
 * makes the same trade and carries the same warning: say it in the code or it becomes the
 * architecture by accident.
 *
 * Two things it must never do. It never calls `setStyle` — `createBaseMap` owns that, and the
 * style-stamping rule that keeps the overlay alive across a basemap switch depends on it. And
 * it never calls `redraw()` on a state change: `redraw()` re-runs `draw` against the *current*
 * style, and `draw` adds its sources unconditionally by contract, so calling it outside a
 * basemap change re-adds existing ids, MapLibre throws, and the overlay degrades to an error
 * line in the status region.
 *
 * The split into `prepareMapView` and the `start` it returns is not decoration: it is webxp's
 * mount/ready split, and MapLibre measures its container on creation. Build the subtree in
 * `mount`, create the map in `ready`. Done in one step the map sizes itself to 0x0, reports
 * its style loaded, fetches every tile and draws nothing.
 */

import {
  validate, layerToMapLibre, applyJoin, checkRequire, interpolate, resolve, expandClass,
} from './mapdoc.mjs';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** A document that will not load renders its reasons. An empty window is not a diagnosis. */
function problemSheet(heading, problems) {
  const box = el('div', 'card mapdoc-problem');
  box.append(el('h2', 'mapdoc-problem-title', heading));
  const list = el('ul', 'mapdoc-problems');
  for (const problem of problems) list.append(el('li', null, problem));
  box.append(list);
  return box;
}

/**
 * Fetch and parse JSON, naming the path on failure.
 *
 * "No data" without saying where it looked is the error message that costs an afternoon.
 */
async function loadJson(path) {
  let response;
  try {
    response = await fetch(path);
  } catch (error) {
    throw new Error(`${path}: ${error.message}`);
  }
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  try {
    return await response.json();
  } catch (error) {
    throw new Error(`${path}: not JSON (${error.message})`);
  }
}

/**
 * Load every source a document declares, apply its joins, assert its `require` clauses.
 *
 * A source marked `optional` contributes a note rather than a problem. That distinction is
 * load-bearing: day 02's noise dataset is absent from a clean clone, and "the page is useful
 * without it and must not fail for its absence". Folding the two together would turn "you
 * have not run the tool" into "the map has no data".
 */
async function loadSources(doc, base) {
  const data = {};
  const problems = [];
  const notes = [];

  // Resolved against the document, not the page. A document says where its data is relative
  // to itself; `fetch` would read a bare path as relative to whatever page happens to be
  // open, which breaks the moment a document is opened from anywhere but one directory.
  const at = (path) => new URL(path, base).href;

  for (const [id, source] of Object.entries(doc.sources)) {
    let collection;
    try {
      collection = await loadJson(at(source.data));
    } catch (error) {
      if (source.optional) {
        notes.push(`${id} unavailable: ${error.message}`);
        data[id] = { type: 'FeatureCollection', features: [] };
      } else {
        problems.push(error.message);
      }
      continue;
    }

    if (!Array.isArray(collection?.features)) {
      problems.push(`source "${id}": ${source.data} has no features array`);
      continue;
    }

    // Fatal even though the file loaded. Rule 8's whole point: the NYC backend falls back to
    // the land boundary and labels which one it returned, so a file with the right name can
    // carry the geometry the document must not draw — 97,703 points of marsh island.
    const required = checkRequire(collection, source.require, id);
    if (required) {
      // `optional` has to cover every way a source can fail, not only its first fetch. The
      // first version pushed a problem here unconditionally, so an optional source with a
      // failing require clause still turned the whole window into a problem sheet.
      if (source.optional) {
        notes.push(required);
        data[id] = { type: 'FeatureCollection', features: [] };
      } else {
        problems.push(required);
      }
      continue;
    }

    let features = collection.features;
    if (source.join) {
      try {
        const side = await loadJson(at(source.join.from));
        const joined = applyJoin(collection, { ...source, join: { ...source.join, side } });
        features = joined.features;
        if (joined.missed.length) {
          const shown = joined.missed.slice(0, 5).join(', ');
          notes.push(`${id}: ${joined.missed.length} feature(s) did not join (${shown})`);
        }
        // Duplicate and keyless side rows. Surfaced rather than resolved by iteration order:
        // which of two rows wins is not a question a renderer should answer silently.
        for (const problem of joined.problems) notes.push(problem);
        // A join that matched nothing is a blank map, and a blank map must not report success.
        if (!features.length && collection.features.length) {
          const why = `source "${id}": the join matched none of ${collection.features.length} features`;
          if (source.optional) notes.push(why);
          else problems.push(why);
          continue;
        }
      } catch (error) {
        if (source.optional) {
          notes.push(`source "${id}" join: ${error.message}`);
          data[id] = { type: 'FeatureCollection', features: [] };
        } else {
          problems.push(`source "${id}" join: ${error.message}`);
        }
        continue;
      }
    }
    data[id] = { type: 'FeatureCollection', features };
  }

  return { data, problems, notes };
}

/** Controls for every state key that declares a label. No label, no control. */
function buildControls(doc, state, onChange) {
  const entries = Object.entries(doc.state || {})
    .filter(([, decl]) => typeof decl.control === 'string');
  if (!entries.length) return null;

  const card = el('div', 'card mapdoc-controls');
  for (const [key, decl] of entries) {
    const row = el('div', 'segment');
    const button = el('button', null, decl.control);
    button.type = 'button';
    // `aria-pressed` rather than a checkbox: this toggles what the map shows, and a pressed
    // button is the era's control for that. No id is minted, so no per-instance suffix is
    // needed here — the ones that are minted carry `chrome.instance`.
    button.setAttribute('aria-pressed', String(Boolean(state[key])));
    button.addEventListener('click', () => {
      state[key] = !state[key];
      button.setAttribute('aria-pressed', String(Boolean(state[key])));
      onChange();
    });
    row.append(button);
    card.append(row);
  }
  return card;
}

/** Legend cards. A legend declares rows, or derives them from a class. */
function buildLegends(doc, state, instance) {
  const built = [];
  for (const [i, legend] of (doc.legends || []).entries()) {
    const rows = legend.class ? expandClass(doc.classes[legend.class]).rows : legend.rows;
    const card = el('div', 'card');
    const titleId = `mapdoc-legend-${instance}-${i}`;
    const title = el('h2', 'mapdoc-legend-title', legend.title || 'Key');
    title.id = titleId;
    card.append(title);

    const list = el('ul', 'mapdoc-legend');
    list.setAttribute('aria-labelledby', titleId);
    for (const row of rows) {
      const item = el('li');
      const swatch = el('span', 'mapdoc-swatch');
      swatch.style.borderTopColor = row.swatch;
      // The width channel, when the class carries one. A key that drops it describes a map
      // the reader is not looking at, and for a reader who cannot separate the hues the width
      // is the only channel there is.
      swatch.style.borderTopWidth = `${row.width === undefined ? 3 : row.width + 2}px`;
      item.append(swatch, el('span', null, row.label));
      list.append(item);
    }
    card.append(list);
    built.push({ card, when: legend.when });
  }
  return built;
}

/**
 * Prepare a map view: load the document and its data, and build the subtree.
 *
 * Call this from `mount`. Insert the returned `root`, then call `start(win)` from `ready`.
 *
 * @param {string} path
 * @returns {Promise<{root: Node, problems: string[], start: (win: object) => Promise<object|null>}>}
 *   On a problem, `root` is a sheet listing it and `start` is a no-op returning null.
 */
export async function prepareMapView(path) {
  const dead = (heading, problems) => ({
    root: problemSheet(heading, problems),
    problems,
    async start(win) {
      win.setStatus(problems.length === 1 ? problems[0] : `${problems.length} problems.`);
      return null;
    },
  });

  let doc;
  try {
    doc = await loadJson(path);
  } catch (error) {
    return dead('This document could not be read', [error.message]);
  }

  const { ok, errors } = validate(doc);
  if (!ok) return dead(`${path} is not a valid map document`, errors);

  const { data, problems, notes } = await loadSources(doc, path);
  if (problems.length) return dead(`${doc.name}: data could not be used`, problems);

  // All dynamic, including `widgets.mjs`. A shared module meant for `mount` imports nothing at
  // module scope, which is what makes it safe for an app to import eagerly by mistake — and
  // what keeps `shared/mapdoc/` liftable, since a static `../../src/` import would tie it to
  // this repo's window manager.
  const [{ buildMapChrome }, { BASEMAPS, createBaseMap }, { Panel }, { group }] = await Promise.all([
    import('../map/chrome.mjs'),
    import('../map/basemap.mjs'),
    import('../map/panel.mjs'),
    import('../../src/widgets.mjs'),
  ]);

  const chrome = buildMapChrome({
    basemaps: BASEMAPS,
    tilt: doc.view?.tilt !== false,
    hint: doc.view?.hint,
    detail: Boolean(doc.select?.length),
  });

  // Per view, in this closure. Not a module variable: two windows of one document would share
  // it and the second would drive the first one's map — the defect every map app in this repo
  // warns about in its own source.
  const state = {};
  for (const [key, decl] of Object.entries(doc.state || {})) {
    state[key] = decl.initial === undefined ? null : decl.initial;
  }

  const legends = buildLegends(doc, state, chrome.instance);
  let reDerive = () => {};
  const controls = buildControls(doc, state, () => reDerive());
  if (controls) chrome.cards.append(controls);
  for (const { card } of legends) chrome.cards.append(card);

  async function start(win) {
    const base = await createBaseMap({
      root: chrome.root,
      tilt: doc.view?.tilt !== false,
      basemap: doc.view?.basemap,
      center: doc.view?.camera?.center,
      zoom: doc.view?.camera?.zoom,
      bounds: doc.view?.camera?.bounds,

      // Called once per basemap, against a fresh and empty style. So it adds everything
      // unconditionally and needs no "already added?" guard — that is the contract, and it is
      // why `state` lives in the closure above rather than in here.
      draw(map, ctx) {
        for (const [id, collection] of Object.entries(data)) {
          map.addSource(id, { type: 'geojson', data: collection });
        }
        for (const layer of doc.layers) {
          const { layer: built, beforeId } = layerToMapLibre(layer, {
            classes: doc.classes, state, ctx,
          });
          map.addLayer(built, beforeId);
        }
      },
    });

    if (!base) {
      // `createBaseMap` already wrote the reason into the status region inside the window.
      win.setStatus('The map could not start.');
      return null;
    }

    // A window closed during the await above never gets its content, so `onClose` has already
    // fired and nothing will release the context unless it happens here.
    if (!win.isOpen) {
      base.destroy();
      return null;
    }

    const { map } = base;
    const panel = chrome.detail ? new Panel(chrome.detail) : null;

    /**
     * Re-apply every state-dependent property to the layers already on the map.
     *
     * Properties, never a rebuild. A rebuild discards the camera and re-runs every fetch, and
     * `redraw()` would re-add existing source ids and throw. A layer needed only in some
     * states declares a `when` on its visibility up front, which is what lets this be a
     * property pass rather than a structural one.
     */
    reDerive = function reDeriveNow() {
      const ctx = { basemap: base.basemap, beforeId: undefined };
      for (const layer of doc.layers) {
        if (!map.getLayer(layer.id)) continue;
        const { layer: built } = layerToMapLibre(layer, { classes: doc.classes, state, ctx });
        for (const [key, value] of Object.entries(built.paint || {})) {
          map.setPaintProperty(layer.id, key, value);
        }
        for (const [key, value] of Object.entries(built.layout || {})) {
          map.setLayoutProperty(layer.id, key, value);
        }
        if (built.filter !== undefined) map.setFilter(layer.id, built.filter);
      }
      for (const { card, when } of legends) {
        if (when !== undefined) card.hidden = !resolve(when, { state });
      }
    };
    reDerive();

    // Selection is a list, and each entry may gate on state, because one slot cannot hold two
    // click targets that exclude each other — which is what the one complex map here does.
    for (const sel of doc.select || []) {
      map.on('click', sel.layer, (event) => {
        if (sel.when !== undefined && !resolve(sel.when, { state })) return;
        const feature = event.features?.[0];
        if (!feature || !panel) return;
        const properties = feature.properties || {};

        // Feature properties are passed as the scope, so a `{when}` in a row reads the
        // feature rather than view state. Same shape, local scope — one renderer for
        // "pick one of two literals", wherever it appears.
        const scope = { state: properties };
        const content = (sel.groups || []).map((grp) => group(
          interpolate(grp.heading, properties),
          {
            columns: grp.columns,
            rows: grp.rows.map((row) => row.map(
              (cell) => interpolate(resolve(cell, scope), properties),
            )),
          },
        ));
        panel.open(
          interpolate(sel.title, properties),
          content,
          sel.foot ? interpolate(sel.foot, properties) : undefined,
        );

        if (sel.writes) {
          state[sel.writes] = properties;
          reDerive();
        }
      });
      map.on('mouseenter', sel.layer, () => { map.getCanvas().style.cursor = 'pointer'; });
      map.on('mouseleave', sel.layer, () => { map.getCanvas().style.cursor = ''; });
    }

    if (panel) {
      // Unconditionally, not only when something is selected: clearing is what closing means,
      // and the Panel's own re-entrancy guard is what makes calling back into it safe.
      panel.onClose = () => {
        for (const sel of doc.select || []) {
          if (sel.writes) state[sel.writes] = null;
        }
        reDerive();
      };
    }

    if (doc.credit) base.say(doc.credit);
    for (const note of notes) base.say(note);
    win.setStatus(notes.length ? notes[0] : `${doc.name}.`);

    // MapLibre holds a WebGL context, several workers and a ResizeObserver. A window closed
    // without this leaks all of them, and a few cycles lose the context for the session.
    win.onClose = () => base.destroy();

    // The handle the checks drive. Nothing in the interface reads it.
    return {
      doc,
      base,
      map,
      state,
      panel,
      notes,
      reDerive: () => reDerive(),
      sourceIds: () => Object.keys(data),
      featureCount: (id) => data[id]?.features.length ?? 0,
      layerIds: () => doc.layers.map((l) => l.id).filter((id) => Boolean(map.getLayer(id))),
      legendRowCount: () => legends.reduce(
        (n, { card }) => n + card.querySelectorAll('.mapdoc-legend li').length, 0,
      ),
      paintOf: (layerId, prop) => map.getPaintProperty(layerId, prop),
      visibilityOf: (layerId) => map.getLayoutProperty(layerId, 'visibility'),
    };
  }

  return { root: chrome.root, problems: [], start };
}
