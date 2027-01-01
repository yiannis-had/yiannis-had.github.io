/*
 * Python REPL engine: CPython in WebAssembly, loaded through Pyodide. It
 * starts Python, connects it to the console, and keeps the visitor's files.
 * helper.js has the Python side, which runs the commands, and explains how
 * they can be stopped.
 *
 * Files in the home directory are kept in this browser (IndexedDB), by one tab
 * at a time: another one gets a copy, whose changes are lost. Variables and
 * packages last as long as the page.
 */
(function (global) {
    "use strict";

    const { Repl } = global;

    // Known to work. Used if the latest release can't be looked up or fails.
    const FALLBACK_VERSION = "314.0.7";
    // The large files, and their size when unpacked. Only for the progress, so
    // it doesn't matter if another release differs a little.
    const LARGE_FILES = ["pyodide.asm.wasm", "python_stdlib.zip"];
    const LARGE_FILES_BYTES = 12_100_000;

    const HOME = "/home/pyodide";

    // How often running code lets the page do something: see helper.js.
    const TICK_MS = 50;
    const SIGALRM = 14;

    const MAX_QUESTION_CHARS = 200;
    // More files than this are only offered together.
    const MAX_LISTED_FILES = 5;

    let ui = null;
    let runtime = null;
    // The module _repl of helper.js, while Python is alive.
    let python = null;
    let welcome = [];

    /* --------------------------------------------------------------------- */
    /* What Python calls                                                     */
    /* --------------------------------------------------------------------- */

    // The end of what has been printed: the question of an input(), to show it
    // in the browser's dialog.
    let printed = "";

    // What was entered for input(), pdb and the like.
    const answers = Repl.createHistory();

    // python.stop() needs a command that has begun. One that hasn't is told in
    // begin() that the visitor has already stopped it.
    let hasBegun = true;
    let stopEarly = false;

    const page = {
        begin() {
            hasBegun = true;
            return stopEarly;
        },

        note: (text) => ui.note(text),
        isOnline: () => navigator.onLine,

        // One turn of the event loop. A timer would be simpler, but takes a
        // second when the tab is hidden.
        turn: () =>
            new Promise((resolve) => {
                const { port1, port2 } = new MessageChannel();
                port1.onmessage = () => resolve();
                port2.postMessage(null);
            }),

        // Resolves to a line with its line break, or to "" for Ctrl+D.
        readLine: () =>
            new Promise((resolve) => {
                const finish = (text) => {
                    ui.takeInput(null);
                    ui.write(text);
                    resolve(text);
                };
                ui.takeInput({
                    asks: true,
                    history: answers,
                    onText: (line) => finish(`${line}\n`),
                    onKey(key, { ctrl, text }) {
                        const isEnd = ctrl && key === "d" && !text;
                        if (isEnd) {
                            finish("");
                        }
                        return isEnd;
                    },
                });
            }),

        // For browsers in which Python can't wait.
        askForLine() {
            const question = printed.split("\n").at(-1).trim();
            const line = global.prompt(question || "Python asks for input");
            const text = line === null ? "" : `${line}\n`;
            ui.write(text);
            printed = "";
            return text;
        },

        showPlot(png, width) {
            const image = document.createElement("img");
            image.alt = "Plot";
            image.width = width;
            image.onload = () => ui.follow();
            image.src = `data:image/png;base64,${png}`;
            ui.addOutput().append(image);
        },
    };

    function createWriter(kind) {
        const decoder = new TextDecoder();
        return {
            write(bytes) {
                const text = decoder.decode(bytes, { stream: true });
                ui.write(text, kind);
                printed = (printed + text).slice(-MAX_QUESTION_CHARS);
                return bytes.length;
            },
        };
    }

    // Python looks at element 0 every now and then while it runs, for the
    // number of a signal, and sets it back to 0.
    function createTicker() {
        let last = 0;
        return {
            get 0() {
                const now = performance.now();
                if (now - last < TICK_MS) {
                    return 0;
                }
                last = now;
                return SIGALRM;
            },
            set 0(value) {},
        };
    }

    /* --------------------------------------------------------------------- */
    /* Start                                                                 */
    /* --------------------------------------------------------------------- */

    // Pyodide fetches these files itself: it shows no progress, and it never
    // says when a download fails. So they are downloaded here first, with
    // Repl.download(), and kept as Blobs to answer Pyodide's fetches with:
    // each file crosses the network once, whatever the browser's cache does.
    async function downloadLargeFiles(baseUrl, step) {
        const received = LARGE_FILES.map(() => 0);
        const blobs = await Promise.all(
            LARGE_FILES.map((file, index) =>
                Repl.download(baseUrl + file, {
                    onProgress(bytes) {
                        received[index] = bytes;
                        const share = (received[0] + received[1]) / LARGE_FILES_BYTES;
                        step.progress(`${Math.min(99, Math.floor(100 * share))}%`);
                    },
                }),
            ),
        );
        const url = (file) => new URL(baseUrl + file, global.location.href).href;
        return new Map(LARGE_FILES.map((file, index) => [url(file), blobs[index]]));
    }

    // Runs start(), with fetch answering for the files just downloaded, so
    // Pyodide doesn't fetch them again. The type is what lets
    // WebAssembly.instantiateStreaming take a Response made from a Blob.
    function withDownloadedFiles(files, start) {
        const realFetch = global.fetch;
        global.fetch = (input, init) => {
            const url = new URL(
                input instanceof Request ? input.url : String(input),
                global.location.href,
            ).href;
            const blob = files.get(url);
            if (!blob) {
                return realFetch.call(global, input, init);
            }
            const type = url.endsWith(".wasm")
                ? "application/wasm"
                : "application/zip";
            return Promise.resolve(
                new Response(blob, { headers: { "Content-Type": type } }),
            );
        };
        return Promise.resolve()
            .then(start)
            .finally(() => {
                global.fetch = realFetch;
            });
    }

    // Resolves to whether files are kept.
    async function mountHome(claim) {
        const { FS } = runtime;
        FS.mount(FS.filesystems.IDBFS, { autoPersist: claim === "ours" }, HOME);
        try {
            await new Promise((resolve, reject) => {
                FS.syncfs(true, (error) => (error ? reject(error) : resolve()));
            });
            return claim === "ours";
        } catch (error) {
            console.warn(error);
            FS.unmount(HOME);
            return false;
        }
    }

    async function load(version, claim) {
        const baseUrl = `https://cdn.jsdelivr.net/pyodide/v${version}/full/`;
        const [download, start] = ui.steps([
            `Download Pyodide ${version} from cdn.jsdelivr.net`,
            "Start Python",
        ]);

        download.start();
        await Repl.loadScript(`${baseUrl}pyodide.js`);
        const downloaded = await downloadLargeFiles(baseUrl, download);
        download.done(`Downloaded Pyodide ${version}`);

        start.start();
        runtime = await withDownloadedFiles(downloaded, () =>
            global.loadPyodide({
                indexURL: baseUrl,
                env: { MPLBACKEND: "module://_repl_plots" },
            }),
        );
        const { FS } = runtime;
        const sitePackages = runtime.pyimport("sysconfig").get_path("purelib");
        for (const [name, source] of Object.entries(Repl.pythonModules)) {
            FS.writeFile(`${sitePackages}/${name}.py`, source);
        }
        // getpass() would read from it, with a dialog for every line.
        FS.unlink("/dev/tty");
        const keepsFiles = await mountHome(claim);

        runtime.setStdout(createWriter("stdout"));
        runtime.setStderr(createWriter("stderr"));
        runtime.registerJsModule("_repl_page", page);
        python = runtime.pyimport("_repl");
        const canStop = await python.check();
        runtime.setInterruptBuffer(createTicker());
        const pythonVersion = runtime.pyimport("platform").python_version();
        start.done(`Started Python ${pythonVersion}`);

        welcome = [
            `Python ${pythonVersion} is ready. `,
            keepsFiles
                ? "Files are kept in this browser, variables are not. "
                : claim === "elsewhere"
                  ? "It is open in another tab too, so changes to files here are not kept. "
                  : "Files and variables are lost when you leave. ",
            canStop ? "" : "This browser can't stop code that never pauses. ",
            "Use ",
            { code: "%pip install <package>" },
            " for packages from PyPI.",
        ];
    }

    // After a fatal error, such as os._exit() or a full C stack, Pyodide's
    // promises may never settle. The error only shows up as an unhandled one.
    // Most unhandled errors are harmless, so see whether Python still answers.
    function watchForDeath() {
        const check = () => {
            if (!python) {
                return;
            }
            try {
                runtime.runPython("1");
            } catch {
                python = null;
                ui.died("Python stopped. Its variables are gone.");
            }
        };
        global.addEventListener("error", check);
        global.addEventListener("unhandledrejection", check);
    }

    /* --------------------------------------------------------------------- */
    /* Files                                                                 */
    /* --------------------------------------------------------------------- */

    function formatSize(bytes) {
        const [size, unit] =
            bytes < 1e3 ? [bytes, "bytes"]
            : bytes < 1e6 ? [bytes / 1e3, "KB"]
            : [bytes / 1e6, "MB"];
        return `${Number(size.toPrecision(2))} ${unit}`;
    }

    async function addFiles(files) {
        if (!python) {
            return;
        }
        for (const file of files) {
            const data = new Uint8Array(await file.arrayBuffer());
            runtime.FS.writeFile(`${HOME}/${file.name}`, data);
            const name = JSON.stringify(file.name);
            ui.note(
                file.name.endsWith(".py")
                    ? `Added ${file.name}. Run it with exec(open(${name}).read())`
                    : `Added ${file.name}. Read it with open(${name}).read()`,
            );
        }
    }

    function fileActions() {
        const files = python.list_files().toJs();
        const total = files.reduce((sum, [, size]) => sum + size, 0);
        const summary = `${files.length} files, ${formatSize(total)}`;
        const actions = files.slice(0, MAX_LISTED_FILES).map(([name, size]) => ({
            label: `Download ${name}`,
            detail: formatSize(size),
            run: () =>
                Repl.saveFile(
                    name.split("/").at(-1),
                    runtime.FS.readFile(`${HOME}/${name}`),
                ),
        }));
        if (files.length > 1) {
            actions.push({
                label: "Download all files",
                detail: `${summary}, in a zip file`,
                run: () => Repl.saveFile("python-files.zip", python.zip_files().toJs()),
            });
        }
        if (files.length > 0) {
            actions.push({
                label: "Delete all files",
                danger: `Delete all files (${summary})? This can't be undone.`,
                run() {
                    python.delete_files();
                    ui.note("The files are deleted.");
                },
            });
        }
        return actions;
    }

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    Repl.createConsole({
        name: "python",
        prompt: ">>>",
        continuationPrompt: "...",
        inputLabel: "Python code",
        indentAfter: /[:([{][ \t]*(?:#.*)?$/,
        downloadSize: "about 6 MB",
        clearNote: "Cleared. Your variables are still there.",
        restartNote: "Variables and packages are lost, kept files are not.",
        meta: 'built with <a href="https://github.com/pyodide/pyodide" target="_blank" rel="noopener noreferrer">Pyodide</a> · runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',
        keys: [
            { label: "ctrl+d", key: "d", ctrl: true },
            "=", "_", "{", "}",
        ],
        exit: "exit()",
        examples: [
            "[n * n for n in range(10)]",
            'input("What is your name? ")',
            "help(str.split)",
        ],
        help: [
            ["Ctrl+Enter", "Run, without waiting for a blank line"],
            ["%pip install", "Install packages from PyPI, for this visit"],
        ],
        get actions() {
            return python
                ? [
                      {
                          label: "Add files",
                          detail: "For open() and import",
                          run: async () =>
                              addFiles(await Repl.pickFiles({ multiple: true })),
                      },
                      ...fileActions(),
                  ]
                : [];
        },

        async start(console) {
            ui = console;
            const claim = await Repl.claimStorage("python");
            await Repl.withLatest(
                ui,
                {
                    name: "Pyodide",
                    npmPackage: "pyodide",
                    fallback: FALLBACK_VERSION,
                },
                (version) => load(version, claim),
            );
            watchForDeath();
        },
        welcome: () => welcome,
        isIncomplete: (source, { explicit }) => python.needs_more(source, explicit),
        async complete(text, caret) {
            const found = python.complete(text.slice(0, caret))?.toJs();
            return found ? Repl.completeName(...found) : null;
        },
        addFiles,
        async run(source) {
            hasBegun = false;
            stopEarly = false;
            // Show the command before Python can hold up the page. Hidden tabs
            // draw no frames, hence the timeout.
            await new Promise((resolve) => {
                global.requestAnimationFrame(() => setTimeout(resolve));
                setTimeout(resolve, 100);
            });
            await python.run(source);
        },
        interrupt() {
            ui.takeInput(null);
            if (hasBegun) {
                python.stop();
            } else {
                stopEarly = true;
            }
        },
    });
})(window);
