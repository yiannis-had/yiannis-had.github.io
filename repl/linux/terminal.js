/*
 * The terminal of the Linux REPL. xterm.js works out what the terminal shows,
 * and this turns it into lines of text in the console, which wrap, scroll and
 * copy like the output of the other REPLs. xterm.js itself is only visible
 * while a full-screen program (vi, top) runs.
 *
 *   Repl.createTerminal(ui, { onInput, onMarker, onResize, onClose })
 *       Loads xterm.js and resolves to the terminal.
 *
 *     ui                    of the console, see console.js
 *     onInput(text)         typed into a full-screen program, or the reply to
 *                           a program that asks the terminal something
 *     onMarker(text)        the shell sent the invisible OSC 133 ; text
 *     onResize(cols, rows)  programs have to be told
 *     onClose()             the visitor wants to end the full-screen program
 *
 * It returns:
 *
 *   cols, rows
 *   write(bytes)            what the shell prints. Resolves when there is room
 *                           for more: a program that prints faster than the
 *                           page can show it has to wait
 *   written()               resolves when all of that was dealt with
 *   openOutput({ running }) show what comes from here on, below what is in the
 *                           console. running: it is from a command, which can
 *                           take the screen or clear the console
 *   closeOutput()           show no more, and take the screen back
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    // xterm.js 6 can't be scrolled by touch.
    const XTERM_URL = "https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0";
    const FIT_ADDON_URL = "https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0";

    // What one command keeps in the console, in rows of the terminal. The
    // oldest go first.
    const MAX_ROWS = 5000;
    const MAX_UNSHOWN_BYTES = 50_000;
    const FRAME_TIMEOUT_MS = 500;

    // Some programs (vi) use the terminal's second screen. Others (top) go to
    // the top of the first one, but so does `clear`, for a moment.
    const SCREEN_DELAY_MS = 150;

    const COLOR_NAMES = [
        "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    ];

    // What keys send to a program, apart from text.
    const KEYS = {
        Enter: "\r",
        Tab: "\t",
        Escape: "\x1b",
        Backspace: "\x7f",
        Delete: "\x1b[3~",
        PageUp: "\x1b[5~",
        PageDown: "\x1b[6~",
    };
    // These depend on a mode that the program chooses.
    const CURSOR_KEYS = {
        ArrowUp: "A",
        ArrowDown: "B",
        ArrowRight: "C",
        ArrowLeft: "D",
        End: "F",
        Home: "H",
    };

    function loadStylesheet(url) {
        return new Promise((resolve, reject) => {
            const link = document.createElement("link");
            link.rel = "stylesheet";
            link.href = url;
            link.onload = () => resolve();
            link.onerror = () => reject(new Error(`Failed to load ${url}`));
            document.head.append(link);
        });
    }

    // Browsers draw no frames of a page in the background.
    function nextFrame() {
        return document.hidden
            ? Promise.resolve()
            : new Promise((resolve) => {
                  global.requestAnimationFrame(resolve);
                  setTimeout(resolve, FRAME_TIMEOUT_MS);
              });
    }

    /* --------------------------------------------------------------------- */
    /* Colours                                                               */
    /* --------------------------------------------------------------------- */

    // The site's colours where it has them, else ones that go with them.
    function readColors() {
        const styles = global.getComputedStyle(document.documentElement);
        const site = (name) => styles.getPropertyValue(name).trim();
        return {
            foreground: site("--fg"),
            background: site("--bg"),
            accent: site("--accent"), // has to be like #d4af37
            // The 16 basic colours, normal and then bright.
            basic: [
                "#6b7280", site("--error"), site("--success"), site("--accent"),
                "#7aa2d6", "#b48ead", "#7fb8c4", site("--fg"),
                site("--dim"), "#ec9a9a", "#7cc97f", "#e6c75a",
                "#9dbde6", "#cbaac6", "#a2d0da", "#ffffff",
            ],
        };
    }

    function createTheme({ foreground, accent, basic }) {
        const theme = {
            background: "#00000000", // the console's own shows
            foreground,
            cursor: accent,
            selectionBackground: `${accent}40`,
        };
        COLOR_NAMES.forEach((name, index) => {
            const bright = `bright${name[0].toUpperCase()}${name.slice(1)}`;
            theme[name] = basic[index];
            theme[bright] = basic[index + 8];
        });
        return theme;
    }

    // A colour of the 256: the basic ones, a 6x6x6 cube, and 24 greys.
    function paletteColor(index, { basic }) {
        if (index < 16) {
            return basic[index];
        }
        if (index >= 232) {
            const grey = 8 + 10 * (index - 232);
            return `rgb(${grey} ${grey} ${grey})`;
        }
        const level = (step) => (step === 0 ? 0 : 55 + 40 * step);
        const cube = index - 16;
        const red = level(Math.floor(cube / 36));
        const green = level(Math.floor(cube / 6) % 6);
        return `rgb(${red} ${green} ${level(cube % 6)})`;
    }

    function cellStyle(cell, colors) {
        const css = (isPalette, isRGB, value) => {
            if (isPalette) {
                return paletteColor(value, colors);
            }
            return isRGB ? `#${value.toString(16).padStart(6, "0")}` : "";
        };
        let color = css(cell.isFgPalette(), cell.isFgRGB(), cell.getFgColor());
        let background = css(cell.isBgPalette(), cell.isBgRGB(), cell.getBgColor());
        // Black is a grey that shows on the console, but not on a colour.
        if (background && color === colors.basic[0]) {
            color = colors.background;
        }
        if (cell.isInverse()) {
            [color, background] = [
                background || colors.background,
                color || colors.foreground,
            ];
        }
        return (
            (color && `color:${color};`) +
            (background && `background:${background};`) +
            (cell.isBold() ? "font-weight:bold;" : "") +
            (cell.isDim() ? "opacity:0.6;" : "") +
            (cell.isItalic() ? "font-style:italic;" : "") +
            (cell.isUnderline() ? "text-decoration:underline;" : "")
        );
    }

    /* --------------------------------------------------------------------- */

    Repl.createTerminal = async function createTerminal(
        ui,
        { onInput, onMarker, onResize, onClose },
    ) {
        // The styles have to be there before xterm.js measures its text.
        await Promise.all([
            loadStylesheet(`${XTERM_URL}/css/xterm.css`),
            Repl.loadScript(`${XTERM_URL}/lib/xterm.js`),
            Repl.loadScript(`${FIT_ADDON_URL}/lib/addon-fit.js`),
        ]);

        const colors = readColors();
        // The console pads the outer one, and xterm.js fills the inner one.
        const screenEl = document.createElement("div");
        const terminalEl = document.createElement("div");
        terminalEl.style.cssText = "height: 100%; overflow: hidden;";
        screenEl.append(terminalEl);
        ui.addScreen({
            element: screenEl,
            focus,
            key: pressKey,
            edit,
            close: onClose,
        });

        const terminal = new global.Terminal({
            allowTransparency: true,
            cursorBlink: true,
            fontFamily: global.getComputedStyle(screenEl).fontFamily,
            lineHeight: 1.35,
            minimumContrastRatio: 4.5,
            scrollback: MAX_ROWS,
            theme: createTheme(colors),
        });
        const fitAddon = new global.FitAddon.FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.open(terminalEl);
        terminal.textarea.setAttribute(
            "aria-label",
            "Terminal input. Press Shift+Tab to leave.",
        );
        fit();

        // Gives programs the size of the output, in characters.
        function fit() {
            const { fontSize } = global.getComputedStyle(screenEl);
            terminal.options.fontSize = Number.parseFloat(fontSize);
            fitAddon.fit();
        }

        ui.onResize(fit);
        terminal.onResize(({ cols, rows }) => onResize(cols, rows));
        terminal.onData(onInput);
        terminal.onWriteParsed(drawSoon);

        // The parser asks these first. After false, xterm.js acts as well.
        terminal.parser.registerOscHandler(133, (text) => {
            onMarker(text);
            return true;
        });
        terminal.parser.registerCsiHandler({ final: "H" }, ([row, column]) => {
            onCursorMove(row, column);
            return false;
        });
        terminal.parser.registerCsiHandler({ final: "J" }, ([part]) => {
            onErase(part);
            return false;
        });
        terminal.buffer.onBufferChange(({ type }) => {
            if (type === "alternate") {
                showScreen();
            } else {
                hideScreen();
            }
        });

        /* ----------------------------------------------------------------- */
        /* Output                                                            */
        /* ----------------------------------------------------------------- */

        /*
         * The part of the terminal that is shown in one element of the
         * console: from `column` in the row `start` on. Rows that have left
         * the terminal's screen can't change any more; `rows` still can.
         * The element has a span for every row, and a line break where the
         * line ends, since the console does its own wrapping.
         */
        let output = null;
        let frame = 0;

        function openOutput({ running }) {
            output = {
                running,
                cleared: false,
                start: terminal.registerMarker(0),
                column: terminal.buffer.active.cursorX,
                element: null,
                rows: [],
                cursor: null, // where it was when this was drawn
                cut: null, // the note that the start is missing
            };
        }

        function closeOutput() {
            draw();
            // A program that took the screen didn't mean to clear the console.
            if (output?.cleared && !screenShown) {
                ui.clear();
            }
            hideScreen();
            output?.start.dispose();
            output?.cursor?.dispose();
            output = null;
        }

        function continueFrom(marker) {
            output.start.dispose();
            output.start = marker;
            output.column = 0;
        }

        function drawSoon() {
            frame ||= global.requestAnimationFrame(draw);
        }

        // The text of a row, in pieces of one style each.
        let cell;
        function readRow(row, from) {
            const line = terminal.buffer.normal.getLine(row);
            const pieces = [];
            let last = null;
            for (let column = from; column < line.length; column++) {
                cell = line.getCell(column, cell);
                if (cell.getWidth() === 0) {
                    continue; // the second half of a wide character
                }
                const style = cell.isAttributeDefault()
                    ? ""
                    : cellStyle(cell, colors);
                if (last?.style !== style) {
                    last = { style, text: "" };
                    pieces.push(last);
                }
                last.text += cell.getChars() || " ";
            }
            if (!terminal.buffer.normal.getLine(row + 1)?.isWrapped) {
                if (last?.style === "") {
                    last.text = last.text.trimEnd();
                }
                pieces.push({ style: "", text: "\n" });
            }
            return pieces;
        }

        function drawRow(index, pieces) {
            const { rows } = output;
            if (!rows[index]) {
                output.element ??= ui.addOutput();
                const element = document.createElement("span");
                output.element.append(element);
                rows[index] = { element, content: null };
            }
            const content = JSON.stringify(pieces);
            if (rows[index].content !== content) {
                rows[index].content = content;
                const { element } = rows[index];
                element.replaceChildren(
                    ...pieces.map(({ style, text }) => {
                        if (!style) {
                            return text;
                        }
                        const span = document.createElement("span");
                        span.style.cssText = style;
                        span.textContent = text;
                        return span;
                    }),
                );
                // Safari takes seconds to wrap a line of many rows that has
                // no spaces, unless it is shown where it can.
                if (!/\s/.test(element.textContent)) {
                    element.append(document.createElement("wbr"));
                }
            }
        }

        function draw() {
            global.cancelAnimationFrame(frame);
            frame = 0;
            // The second screen, of full-screen programs, isn't part of this.
            if (!output || terminal.buffer.active.type === "alternate") {
                return;
            }
            // Has the visitor cleared the console? The line that the cursor
            // was in goes on: it may be a question.
            const [first] = output.rows;
            if (first && first.element.parentNode !== output.element) {
                output.rows = [];
                continueFrom(output.cursor);
                output.cursor = null;
            }

            const buffer = terminal.buffer.normal;
            const cursorRow = buffer.baseY + buffer.cursorY;
            let end = buffer.cursorX > 0 ? cursorRow : cursorRow - 1;
            for (let row = buffer.length - 1; row > end; row--) {
                if (buffer.getLine(row).translateToString(true)) {
                    end = row;
                }
            }

            // -1 if so much came at once that it is gone from the terminal.
            const missed = output.start.line < 0;
            const start = Math.max(output.start.line, 0);
            const { column } = output;
            if (
                column > 0 &&
                start === end &&
                !buffer.getLine(start).translateToString(true, column)
            ) {
                return; // nothing yet after what the last command printed
            }
            for (let row = start; row <= end; row++) {
                drawRow(row - start, readRow(row, row === start ? column : 0));
            }
            for (const { element } of output.rows.splice(end - start + 1)) {
                element.remove();
            }
            const settled = Math.min(end + 1, buffer.baseY) - start;
            if (settled > 0) {
                output.rows.splice(0, settled);
                continueFrom(
                    terminal.registerMarker(start + settled - cursorRow),
                );
            }
            output.cursor?.dispose();
            output.cursor = terminal.registerMarker(0);
            dropOldest(missed);
            ui.follow();
        }

        function dropOldest(missed) {
            const { element } = output;
            const extra = element ? element.childElementCount - MAX_ROWS : 0;
            if (!element || (extra <= 0 && !missed)) {
                return;
            }
            if (output.cut?.parentNode !== element) {
                output.cut = document.createElement("span");
                output.cut.className = "repl-note";
                output.cut.textContent = "Earlier lines were left out.\n";
                element.prepend(output.cut);
            }
            for (let index = 0; index < extra; index++) {
                output.cut.nextSibling.remove();
            }
        }

        /* ----------------------------------------------------------------- */
        /* Full-screen programs                                              */
        /* ----------------------------------------------------------------- */

        let screenShown = false;
        let screenTimer = 0;

        function onCursorMove(row, column) {
            const home = (row || 1) === 1 && (column || 1) === 1;
            if (home && output?.running) {
                screenTimer ||= setTimeout(showScreen, SCREEN_DELAY_MS);
            }
        }

        // `clear` goes to the top and erases what is below, and in most
        // terminals also what has scrolled away (3).
        function onErase(part) {
            const { type, cursorX, cursorY } = terminal.buffer.active;
            const home = type === "normal" && cursorX === 0 && cursorY === 0;
            if (home && output?.running) {
                output.cleared = true;
                if (part === 3) {
                    output.element?.replaceChildren();
                    output.rows = [];
                    continueFrom(terminal.registerMarker(0));
                }
            }
        }

        function showScreen() {
            screenShown = true;
            // On touch screens the console's input has the focus instead.
            terminal.options.cursorInactiveStyle = ui.isTouch()
                ? "block"
                : "outline";
            terminal.options.screenReaderMode = true;
            ui.showScreen();
        }

        function hideScreen() {
            clearTimeout(screenTimer);
            screenTimer = 0;
            if (screenShown) {
                screenShown = false;
                terminal.options.screenReaderMode = false;
                ui.hideScreen();
            }
        }

        // Leave these to the browser: Ctrl+C copies while text is selected,
        // Ctrl+V pastes, and Shift+Tab moves to the buttons.
        terminal.attachCustomKeyEventHandler((event) => {
            const key = event.key.toLowerCase();
            const ctrl = event.ctrlKey && !event.altKey && !event.metaKey;
            return !(
                (key === "tab" && event.shiftKey) ||
                (ctrl && key === "v") ||
                (ctrl && key === "c" && terminal.hasSelection())
            );
        });

        function focus() {
            terminal.focus();
        }

        // Keys from the key row and, on touch screens, from the keyboard.
        function pressKey(key, { ctrl }) {
            let input = KEYS[key];
            if (ctrl) {
                // A control character is its letter without the upper bits.
                input = /^[a-uw-z]$/i.test(key)
                    ? String.fromCharCode(key.charCodeAt(0) & 0x1f)
                    : null;
            } else if (key in CURSOR_KEYS) {
                const { applicationCursorKeysMode } = terminal.modes;
                input = `\x1b${applicationCursorKeysMode ? "O" : "["}${CURSOR_KEYS[key]}`;
            }
            if (input) {
                onInput(input);
            }
            return Boolean(input);
        }

        function edit(removed, text) {
            onInput(
                KEYS.Backspace.repeat(removed) +
                    text.replaceAll("\n", KEYS.Enter),
            );
        }

        /* ----------------------------------------------------------------- */

        let unshown = 0;

        function written(data = "") {
            return new Promise((resolve) => terminal.write(data, resolve));
        }

        return {
            get cols() {
                return terminal.cols;
            },
            get rows() {
                return terminal.rows;
            },
            async write(bytes) {
                unshown += bytes.length;
                const shown = written(bytes).then(() => {
                    unshown -= bytes.length;
                });
                if (unshown > MAX_UNSHOWN_BYTES) {
                    await shown;
                    await nextFrame();
                }
            },
            written: () => written(),
            openOutput,
            closeOutput,
        };
    };
})(window);
