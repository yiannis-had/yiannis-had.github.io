# REPLs

Python, PostgreSQL and Debian Linux, each running entirely in the visitor's
browser. There is no server, no build step and no dependency to install: the
pages are plain scripts, and the runtimes come from a CDN.

## Files

| File | What it owns |
| --- | --- |
| `console.js` | The console all REPLs share: markup, state, keys, layout, the panel behind "more". **Its header describes what an engine provides and what it gets.** |
| `editor.js` | The input: indentation, history, undo |
| `output.js` | The output: blocks, scrolling, copying |
| `settings.js` | What is kept in `localStorage`, under `repl.*` |
| `runtime.js` | Helpers for engines: downloads, versions, files, one tab at a time |
| `repl.css` | The look of the console |
| `python/repl.js` | Python engine, on Pyodide |
| `python/helper.js` | Its Python side: running, stopping, `input()`, `%pip`, plots |
| `postgres/repl.js` | Postgres engine, on PGlite |
| `postgres/sql.js` | Splitting SQL into statements, laying out results |
| `postgres/worker.js` | The database server, in a worker |
| `linux/repl.js` | Linux engine, on unkernel (its service worker too, for the image's progress) |
| `linux/terminal.js` | Shows what the shell prints, on xterm.js |

All scripts are classic scripts that share one global, `Repl`. Modules would
not load from a page that was opened from disk.

## Running it locally

Open an `index.html` in a browser, or serve the repository with any web server.
Either way you need to be online. From disk, some things differ:

- Linux reads its disk image from www.yiannis.cy, so the site must have been
  deployed with it. It also runs on the page's own thread, not in a worker.
- Safari can't keep Postgres databases. The page says so.

## Adding a REPL

Copy one of the `index.html` files, write a `repl.js` that calls
`Repl.createConsole(engine)`, and link the page from `repl/index.html`.

## Updating versions

- **Python** uses the latest Pyodide, and `FALLBACK_VERSION` if that fails. Now
  and then, set the fallback to a newer release that you have tried.
- **Postgres** is pinned, because saved databases can't be opened by another
  major version of PostgreSQL. `PGLITE_VERSION` and `TOOLS_VERSION` belong
  together.
- **Linux** is pinned, because the kernel and the disk image must be from the
  same release. Change these together:
  - in `linux/repl.js`: `UNKERNEL_VERSION` (keep it on one line, the deploy
    workflow reads it), and `IMAGE_NAME` and `IMAGE_BYTES` for the new image
  - in `.github/workflows/deploy-to-gh-pages.yml`: `IMAGE` and `SHA256`

The sizes that the pages mention, in `repl/index.html` and in each `repl.js`,
are what a first visit transfers, compressed. Measure them again after an
update.

The disk image (78 MB) is not in the repository. The deploy workflow downloads
it from unkernel's GitHub release, checks its hash and publishes it with the
site. That is the only check: the browser doesn't verify the image again, and
the `sha256` option of unkernel is only a label.

## Services the pages use

| Service | For |
| --- | --- |
| cdn.jsdelivr.net, data.jsdelivr.com | The runtimes, and the latest version of Pyodide |
| pypi.org, files.pythonhosted.org | `%pip install` |
| mirrors.sdu.edu.cn | `apt` in Linux |

A browser can only read a Debian mirror that allows requests from any site, and
few do. This one belongs to Shandong University. `apt` checks Debian's
signatures, so a mirror can't change packages, but it does see who downloads
what. To use another one, such as a small proxy of your own, change
`APT_MIRROR` in `linux/repl.js`.
