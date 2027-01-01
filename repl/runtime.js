/*
 * What engines need to load a runtime, keep files, and move files in and out.
 * Nothing here knows about the console, except that Repl.withLatest() reports
 * its steps to it.
 *
 *   Repl.loadScript(url)
 *       Runs a classic script. Rejects if it can't be loaded.
 *
 *   Repl.download(url, { onProgress })
 *       Resolves to a Blob. onProgress(bytes) gets the number of bytes so
 *       far, after decompression, so compare it with the unpacked size.
 *       Rejects on an HTTP error, and when nothing arrives for a while.
 *
 *   Repl.withLatest(ui, { name, npmPackage, fallback }, load)
 *       Calls load(version) with the latest release of an npm package. If
 *       that fails, calls it once more with the fallback, a version that is
 *       known to work. Resolves to what load() returned.
 *
 *   Repl.claimStorage(name)
 *       Asks to be the one tab that uses what `name` keeps in this browser.
 *       Resolves to
 *         "ours"         until this tab closes
 *         "elsewhere"    another tab has it: work on something temporary
 *         "unavailable"  the browser can't tell, so nothing should be kept
 *
 *   Repl.saveFile(name, data)
 *       Offers a string, Blob or bytes as a download.
 *
 *   Repl.pickFiles({ multiple })
 *       Lets the visitor choose files. Resolves to an array of File, empty if
 *       they cancel. Call it right from a click or a key press: later, the
 *       browser refuses, and this rejects.
 *
 *   Repl.copyText(text)
 *       Puts text on the clipboard. Rejects if the browser refuses.
 *
 *   Repl.completeName(typed, names)
 *       What an engine's complete() resolves to, for the start of a name and
 *       what the whole name can be: { insert, choices }, where insert is what
 *       all the choices go on with.
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    const NPM_LATEST_URL = "https://data.jsdelivr.com/v1/package/resolve/npm";
    const VERSION_RE = /^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?$/;
    // Mobile connections can take a while to open the first connection.
    const LOOKUP_TIMEOUT_MS = 15_000;
    const STALL_MS = 20_000;

    Repl.loadScript = function loadScript(url) {
        return new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = url;
            script.onload = () => resolve();
            script.onerror = () => reject(new Error(`Failed to load ${url}`));
            document.head.append(script);
        });
    };

    Repl.download = async function download(url, { onProgress } = {}) {
        const controller = new AbortController();
        let timer;
        const expectMore = () => {
            clearTimeout(timer);
            timer = setTimeout(
                () => controller.abort(new Error(`${url} stopped arriving`)),
                STALL_MS,
            );
        };

        expectMore();
        try {
            // The default cache mode, so that a second visit, or the runtime
            // itself, gets the file from the browser's cache.
            const response = await fetch(url, { signal: controller.signal });
            if (!response.ok) {
                throw new Error(`${url} answered HTTP ${response.status}`);
            }
            const reader = response.body.getReader();
            const chunks = [];
            let bytes = 0;
            for (;;) {
                expectMore();
                const { done, value } = await reader.read();
                if (done) {
                    return new Blob(chunks);
                }
                chunks.push(value);
                bytes += value.length;
                onProgress?.(bytes);
            }
        } finally {
            clearTimeout(timer);
        }
    };

    async function latestVersion(npmPackage) {
        const response = await fetch(`${NPM_LATEST_URL}/${npmPackage}@latest`, {
            signal: AbortSignal.timeout(LOOKUP_TIMEOUT_MS),
        });
        if (!response.ok) {
            throw new Error(`Version lookup answered HTTP ${response.status}`);
        }
        const { version } = await response.json();
        if (!VERSION_RE.test(version)) {
            throw new Error(`Unexpected version: ${version}`);
        }
        return version;
    }

    Repl.withLatest = async function withLatest(
        ui,
        { name, npmPackage, fallback },
        load,
    ) {
        const [lookup] = ui.steps([`Look up the latest ${name} release`]);
        let version = fallback;
        lookup.start();
        try {
            version = await latestVersion(npmPackage);
            lookup.done(`Latest ${name} release: ${version}`);
        } catch (error) {
            console.warn(error);
            lookup.done(`Using ${name} ${fallback} (couldn't look up the latest)`);
        }

        try {
            return await load(version);
        } catch (error) {
            if (version === fallback) {
                throw error;
            }
            console.warn(error);
            const [retry] = ui.steps([`Use ${name} ${fallback} instead`]);
            retry.done();
            return load(fallback);
        }
    };

    Repl.claimStorage = async function claimStorage(name) {
        const { locks, storage } = navigator;
        // Missing on plain http from another device.
        if (!locks) {
            return "unavailable";
        }
        const claim = await new Promise((resolve) => {
            locks
                .request(`${name}-repl-disk`, { ifAvailable: true }, (lock) => {
                    resolve(lock ? "ours" : "elsewhere");
                    return lock && new Promise(() => {}); // until the tab closes
                })
                .catch(() => resolve("unavailable"));
        });

        if (claim === "ours") {
            // Ask the browser not to delete the files when it needs space.
            // Firefox asks the visitor, so wait until they use the page.
            const persist = () => storage?.persist?.().catch(() => {});
            document.addEventListener("keydown", persist, { once: true });
        }
        return claim;
    };

    Repl.saveFile = function saveFile(name, data) {
        const link = document.createElement("a");
        link.href = URL.createObjectURL(new Blob([data]));
        link.download = name;
        link.click();
        // Safari reads the file only after the click.
        setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
    };

    Repl.pickFiles = function pickFiles({ multiple = false } = {}) {
        return new Promise((resolve, reject) => {
            if (navigator.userActivation?.isActive === false) {
                reject(
                    new Error(
                        "The browser lets a page ask for files only right after a click or a key press. Try again.",
                    ),
                );
                return;
            }
            const picker = document.createElement("input");
            picker.type = "file";
            picker.multiple = multiple;
            picker.onchange = () => resolve([...picker.files]);
            picker.oncancel = () => resolve([]);
            picker.click();
        });
    };

    Repl.copyText = async function copyText(text) {
        if (navigator.clipboard) {
            await navigator.clipboard.writeText(text);
            return;
        }
        // On plain http from another device there is only the old way.
        let copied = false;
        const fill = (event) => {
            event.clipboardData.setData("text/plain", text);
            event.preventDefault();
            copied = true;
        };
        document.addEventListener("copy", fill, { once: true });
        document.execCommand("copy");
        document.removeEventListener("copy", fill);
        if (!copied) {
            throw new Error("The browser didn't allow copying");
        }
    };

    Repl.completeName = function completeName(typed, names) {
        const choices = [...new Set(names)]
            .filter((name) => name && name.startsWith(typed))
            .sort();
        let common = choices[0] ?? typed;
        for (const choice of choices) {
            while (!choice.startsWith(common)) {
                common = common.slice(0, -1);
            }
        }
        return { insert: common.slice(typed.length), choices };
    };
})(window);
