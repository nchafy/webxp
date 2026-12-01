# shared/mapdoc

A map as a **document** rather than a program. `apps/mapview/` is a generic handler with no map
of its own: it reads a `.map` file and builds sources, joins, layers, paint, a legend and a
detail panel from what that file declares.

The format belongs to [web-os](https://github.com/nchafy/web-os) —
`docs/designs/map-packages.md` there is normative, and `docs/designs/MAP-REVIEW-FINDINGS.md`
records the critiques that shaped it. **This is its reference implementation, special-cased
here**, because web-os has no runtime yet: its `src/` is empty until its M0, and the milestone
that puts a pixel inside a window is M8. It is adopted there unchanged, where a handler is
reached through `spawn` and the surface is a transferred `OffscreenCanvas`. Same trade as
web-os's own M4a, written down so it does not become the architecture by accident.

## The two halves

| File | What it is |
| --- | --- |
| `mapdoc.mjs` | Pure. Validation, class expansion, substitution, joins, interpolation. No DOM, no network, no map — so the whole of a document's meaning is checkable without a browser. |
| `view.mjs` | The side effects. `prepareMapView(path)` loads and builds; the `start(win)` it returns creates the map. |

The split is not decoration. `prepareMapView` runs in `mount` and `start` in `ready`, because
MapLibre measures its container on creation: done in one step the map sizes itself to 0x0,
reports its style loaded, fetches every tile and draws nothing.

Nothing here imports anything at module scope except its own sibling. A shared module meant for
`mount` has to be safe for an app to import eagerly by mistake, and a static `../../src/` import
would also tie this directory to webxp's window manager and make it unliftable.

## Run the checks

```sh
node shared/mapdoc/check.mjs                      # the format's logic
node shared/mapdoc/check.mjs --self-test          # proves the harness names a vacuous check
node shared/mapdoc/check_documents.mjs            # the real documents and their data
node shared/mapdoc/check_documents.mjs --self-test
```

**Every check carries its own negative control, and the control runs every time.**
`check(name, must, mustNot)` takes two functions: `must` has to hold, and `mustNot` — the same
code path with one thing broken — has to not hold. A vacuous `must` is caught because its
`mustNot` holds as well.

That shape exists because the first version of these files took a `--prove-failure` flag
implemented as `ok = !ok`. Inverting the *result* of an assertion rather than the code under
test is tautological: the inverted run succeeds exactly when the normal run succeeds. It
reported "all 40 checks failed, as they must" with a deliberately vacuous check present. There
is now no flag to forget, and `--self-test` is the check on the checker.

## Writing a document

`apps/mapview/documents/nyc-council-districts.map` is the worked example. The rules that bite:

- **`columns` is required on a select group.** `src/widgets.mjs`'s `group` only renders a table
  when `columns` is an array; without it each row reaches `fillCell`, which reads an array cell
  as `[text, href]` and renders the label as a link whose href is the value.
- **`$state.x` substitutes a raw value; `{when, true, false}` picks one of two literals.** Two
  forms because MapLibre has two kinds of slot. `layout.visibility` is constant-only and rejects
  expressions, so a substituted boolean there is a style MapLibre refuses.
- **`beforeId` is per-layer.** `$ctx.beforeId` is the insertion point that keeps place labels
  above the overlay. Omitting it means on top.
- **A `require` clause reads a property, not a filename.** The NYC backend prefers the
  water-included boundary and *falls back to the land set*, labelling which one it returned — so
  `districts.geo.json` can legitimately carry 97,703 points of marsh island. The clause is how a
  document refuses to draw it.
- **Unknown keys are errors at every level**, including nested ones. A typo that is silently
  dropped is a feature that silently does not work.
- **`window`, `styles` and `hooks` are rejected.** The app spec owns the window and the
  stylesheets; the five hooks are specified in web-os and not implemented here. Rejected rather
  than accepted and ignored.

## What is not built

All five hooks — `data`, `derive`, `cards`, `navigate`, `camera`. A document needing imperative
JavaScript cannot be written yet, which is why `apps/day-02-lines/` is still a hand-written app
and why the claim that it is expressible in this format is still a claim.
