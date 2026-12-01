/* Map viewer — one generic handler for every map document.
 *
 * This is the app that makes a map a *document* rather than a program. It has no map of its
 * own: hand it a path with `launch('mapview', { path })` and it renders whatever that document
 * declares. Thirty maps are thirty documents and no new modules.
 *
 * The format and the reasoning are in `../../../web-os/docs/designs/map-packages.md`; the
 * implementation is `shared/mapdoc/`. web-os owns the format and cannot run it yet — its
 * `src/` is empty until its M0 — so this is the reference implementation, SPECIAL-CASED here
 * and adopted there at its M7/M8, where `exec` is reached through `spawn` and the surface is a
 * transferred `OffscreenCanvas`. Same trade as web-os's own M4a, and the same warning: it is
 * written down so it does not become the architecture by accident.
 *
 * NOT a singleton, deliberately. `singleton` is checked against a window's `programId`, and
 * this one program serves every document — so a singleton here would focus whichever map was
 * already open, discard the new path with a console warning, and leave the reader looking at
 * the wrong map.
 */

//: The document a bare launch opens, so the Start menu entry and the desktop icon lead
//: somewhere rather than to an empty window asking for an argument.
const DEFAULT_DOCUMENT = 'documents/nyc-council-districts.map';

//: Where `shared/fs/mount.json` mounts this repository. Read from the index's own `root`, so
//: the two cannot drift.
const MOUNT_ROOT = '/usr/src/webxp';

/**
 * Turn a launch argument into something `fetch` can read.
 *
 * `args.path` is a **VFS** path by convention — `FILE_PROGRAMS` only names programs that read
 * `args.path` as a file, and the terminal and Explorer hand over filesystem paths. The
 * generator reads over HTTP, because a map's data is tens of thousands of coordinates and the
 * mount index refuses anything over its text ceiling, so the geometry is not in the VFS as
 * text at all.
 *
 * The repository is mounted at one known point, so one prefix swap reconciles them. Without
 * this the `.map` association resolved to this app and then handed a `/usr/src/webxp/…` path
 * straight to `fetch`, which answered 404.
 */
function httpPathFor(vfsPath) {
  const path = String(vfsPath);
  if (path.startsWith(`${MOUNT_ROOT}/`)) {
    return new URL(path.slice(MOUNT_ROOT.length + 1), document.baseURI).href;
  }
  // Not under the mount: treat it as already fetchable, and let the generator report a 404
  // naming the path if it is not.
  return path;
}

export default {
  id: 'mapview',
  name: 'Map viewer',
  filetype: 'map',
  onDesktop: true,
  width: 900,
  height: 620,
  status: true,
  styles: ['../../shared/map/map.css', 'app.css'],

  async mount({ win, args }) {
    const { prepareMapView } = await import('../../shared/mapdoc/view.mjs');
    const path = args?.path
      ? httpPathFor(args.path)
      : new URL(DEFAULT_DOCUMENT, import.meta.url).href;

    // Loaded and built here, created in `ready`. MapLibre measures its container when it is
    // created, and during `mount` the nodes have no box — what `mount` returns is what gets
    // inserted — so a map created here sizes itself to 0x0, reports its style loaded, fetches
    // every tile and draws nothing.
    const view = await prepareMapView(path);

    // On the window, not in a module variable: two windows of this app would otherwise share
    // it and the second would drive the first one's map.
    win.app = { view, path };
    // Not `this.name`: the desktop calls `mount` detached from the spec object, so `this` is
    // undefined here and reading it throws before the problem sheet can ever be shown — which
    // turned a document that reports its faults into a window that reports nothing.
    if (view.problems.length) win.setTitle('Map viewer — could not open');
    return view.root;
  },

  async ready({ win }) {
    const { view } = win.app;
    // `start` is a no-op returning null when the document would not load; the window is
    // already showing why, so there is nothing to add here.
    win.mapview = await view.start(win);
  },
};
