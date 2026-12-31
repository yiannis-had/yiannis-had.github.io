/*
 * What the visitor chose, and what they typed, kept in this browser.
 *
 *   Repl.settings.get(name, fallback)
 *   Repl.settings.set(name, value)     any JSON value
 *   Repl.settings.forget(kind)         delete "<engine>.<kind>" of every engine
 *
 * Everything is in localStorage under "repl.<name>", which all REPL pages
 * share. What belongs to one of them starts with its engine's name, such as
 * "python.history".
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});
    const PREFIX = "repl.";

    // Storage can be off or full, as in some private windows. Then values
    // last as long as the page.
    const memory = new Map();

    Repl.settings = {
        get(name, fallback) {
            if (memory.has(name)) {
                return memory.get(name);
            }
            try {
                const text = global.localStorage.getItem(PREFIX + name);
                return text === null ? fallback : JSON.parse(text);
            } catch {
                return fallback;
            }
        },

        set(name, value) {
            try {
                global.localStorage.setItem(PREFIX + name, JSON.stringify(value));
                memory.delete(name); // other tabs may change it from now on
            } catch {
                memory.set(name, value);
            }
        },

        forget(kind) {
            const isKind = (name) => name.endsWith(`.${kind}`);
            for (const name of [...memory.keys()].filter(isKind)) {
                memory.delete(name);
            }
            try {
                const { localStorage } = global;
                for (const key of Object.keys(localStorage)) {
                    if (key.startsWith(PREFIX) && isKind(key)) {
                        localStorage.removeItem(key);
                    }
                }
            } catch {
                // Nothing was stored.
            }
        },
    };
})(window);
