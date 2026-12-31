/*
 * Linux REPL engine (Alpine Linux on a kernel in WebAssembly, unkernel).
 *
 * The shared console is loaded first and exposes createReplConsole(); this
 * file describes the Linux machine and starts the console.
 *
 * One login shell on a terminal runs every command. xterm.js works out what
 * the terminal shows, and the console gets that as lines of text. xterm.js
 * itself is only visible while a full-screen program (vi, top) runs.
 */
(function (global) {
    "use strict";

    // Unlike the other runtimes this one is not the latest release: the
    // kernel and the image in alpine.js have to be from the same one. After
    // an update to a newer Alpine, visitors who installed packages have to
    // run `apk upgrade`.
    const UNKERNEL_VERSION = "0.3.0-261211-8c60aa6";
    const UNKERNEL_URL = `https://cdn.jsdelivr.net/npm/unkernel@${UNKERNEL_VERSION}/dist/web.mjs`;
    const SHORT_VERSION = UNKERNEL_VERSION.replace(/-.*/, "");

    // xterm.js 6 can't be scrolled by touch.
    const TERMINAL_URLS = [
        "https://cdn.jsdelivr.net/npm/@xterm/xterm@5.5.0/lib/xterm.js",
        "https://cdn.jsdelivr.net/npm/@xterm/addon-fit@0.10.0/lib/addon-fit.js",
    ];

    // A page can't open the machine's internet connections, only fetch
    // packages for it, from a mirror that allows it. apk checks their
    // signatures.
    const APK_HOST = "dl-cdn.alpinelinux.org";
    const APK_MIRROR = "https://mirror.tux.si";

    // Other connections would need a relay (a Wisp server). An address that
    // can't exist makes them fail at once; with none they take 10 seconds.
    const NO_RELAY = "wss://relay.invalid/";

    /*
     * The page puts each command in INPUT_FILE and types RUN_COMMAND, so what
     * the shell echoes is always the same and a command can have any length.
     * Invisible markers (OSC 133) tell when its output starts and, in the
     * prompt, that the shell is ready for the next one.
     */
    const INPUT_FILE = "/run/repl/input";
    const RUN_COMMAND = ". /run/repl/run\r";

    // Runs at every start. The shell reads kw-*.sh files, also when it isn't
    // a login shell (sudo su). No pager: the console scrolls.
    const PREPARE = String.raw`
        set -e
        mkdir -p /run/repl
        cat > /run/repl/run <<'END'
_repl_status=$?
printf '\033c\033]133;C\a'
cat /run/repl/input >> ~/.ash_history
(exit $_repl_status)
. /run/repl/input
END
        cat > /etc/profile.d/kw-repl.sh <<'END'
PS1='\[\e]133;P;\$;$HOME;$PWD\a\]'
HISTFILE=/dev/null
export PAGER=cat
history() { cat -n ~/.ash_history; }
END
    `;

    // Runs once per image, so that later changes by the visitor stay. Adds the
    // community packages, which the image lists apart. The page can only
    // answer apk's requests if they are plain http. The links are commands
    // (node, claude, ...) that download themselves from elsewhere; without
    // them, the shell installs node and others with apk. The README is about
    // unkernel's own site.
    const SETUP = `
        set -e
        image=$(cat /usr/lib/kw-image)
        if [ "$(cat /etc/repl-image 2>/dev/null)" = "$image" ]; then exit; fi
        cd /run/kw-lower/kw/distro
        cat etc/apk/repositories etc/kw-apk-lazy | sed 's/^https:/http:/' > /etc/apk/repositories
        sed 's/^https:/http:/' etc/kw-apk-lazy > /etc/kw-apk-lazy
        find /usr/lib/kw/bin -type l -delete
        if cmp -s home/user/README /home/user/README; then rm /home/user/README; fi
        echo "$image" > /etc/repl-image
    `;

    // Where the files are when the saved system is too damaged to start.
    const SAVED_HOME = "/data/distros/alpine/upper/home/user";

    // A second tab gets a copy of the saved files, in memory, up to this size.
    const MAX_COPY_BYTES = 256 * 2 ** 20;

    const HALT_TIMEOUT_MS = 3000;
    const START_TIMEOUT_MS = 20_000;
    const MAX_UNSHOWN_BYTES = 50_000;
    const FRAME_TIMEOUT_MS = 500;
    const SAVE_DELAY_MS = 200;

    const replEl = document.getElementById("repl");
    const outputEl = document.getElementById("repl-output");
    const screenEl = document.getElementById("repl-screen");
    const terminalEl = document.getElementById("repl-terminal");
    const formEl = document.getElementById("repl-form");
    const inputEl = document.getElementById("repl-input");
    const promptEl = document.getElementById("repl-prompt");
    const runButton = document.getElementById("repl-run");
    const resetButton = document.getElementById("repl-reset");
    const clearButton = document.getElementById("repl-clear");

    const TOUCH = global.matchMedia("(pointer: coarse)").matches;

    let api = null;

    function delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    // Browsers draw no frames of a page in the background.
    function nextFrame() {
        return document.hidden
            ? Promise.resolve()
            : Promise.race([
                  new Promise(global.requestAnimationFrame),
                  delay(FRAME_TIMEOUT_MS),
              ]);
    }

    /* --------------------------------------------------------------------- */
    /* Terminal                                                              */
    /* --------------------------------------------------------------------- */

    const MAX_LINES = 5000;

    // The 16 basic colours, normal and then bright.
    const COLORS = [
        "#6b7280", "#e07a7a", "#4caf50", "#d4af37",
        "#7aa2d6", "#b48ead", "#7fb8c4", "#d1d5db",
        "#8995a7", "#ec9a9a", "#7cc97f", "#e6c75a",
        "#9dbde6", "#cbaac6", "#a2d0da", "#ffffff",
    ];
    const COLOR_NAMES = [
        "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
    ];

    function terminalTheme() {
        const theme = {
            background: "#00000000",
            foreground: "#d1d5db",
            cursor: "#d4af37",
            selectionBackground: "#d4af3740",
        };
        COLOR_NAMES.forEach((name, index) => {
            const bright = `bright${name[0].toUpperCase()}${name.slice(1)}`;
            theme[name] = COLORS[index];
            theme[bright] = COLORS[index + 8];
        });
        return theme;
    }

    // A colour of the 256: the basic ones, a 6x6x6 cube, and 24 greys.
    function paletteColor(index) {
        if (index < 16) {
            return COLORS[index];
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

    function rgbColor(value) {
        return `#${value.toString(16).padStart(6, "0")}`;
    }

    function cellStyle(cell) {
        let color = cell.isFgPalette()
            ? paletteColor(cell.getFgColor())
            : cell.isFgRGB()
              ? rgbColor(cell.getFgColor())
              : "";
        let background = cell.isBgPalette()
            ? paletteColor(cell.getBgColor())
            : cell.isBgRGB()
              ? rgbColor(cell.getBgColor())
              : "";
        if (cell.isInverse()) {
            [color, background] = [background || "#0c0d12", color || "#d1d5db"];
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

    let terminal = null;
    let fitAddon = null;

    function setUpTerminal() {
        const styles = global.getComputedStyle(outputEl);
        terminal = new global.Terminal({
            allowTransparency: true,
            cursorBlink: true,
            // On touch screens the input has the focus, never the terminal.
            cursorInactiveStyle: TOUCH ? "block" : "outline",
            fontFamily: styles.fontFamily,
            fontSize: Number.parseFloat(styles.fontSize),
            lineHeight: 1.35,
            scrollback: MAX_LINES,
            theme: terminalTheme(),
        });
        fitAddon = new global.FitAddon.FitAddon();
        terminal.loadAddon(fitAddon);
        terminal.open(terminalEl);
        terminal.textarea.setAttribute(
            "aria-label",
            "Terminal input. Press Shift+Tab to leave.",
        );

        // Keys typed in a full-screen program, and replies to programs that
        // ask the terminal something.
        terminal.onData(type);
        terminal.onWriteParsed(renderSoon);
        terminal.buffer.onBufferChange((buffer) => {
            if (buffer.type === "alternate") {
                showScreen();
            } else {
                hideScreen();
            }
        });
        terminal.parser.registerOscHandler(133, (data) => {
            onMarker(data);
            return true;
        });
        terminal.parser.registerCsiHandler({ final: "H" }, (params) => {
            onCursorMove(params);
            return false; // and let xterm.js handle it
        });
        terminal.parser.registerCsiHandler({ final: "J" }, () => {
            onErase();
            return false;
        });

        // Leave these to the browser: Ctrl+C copies while text is selected,
        // Ctrl+V pastes, and Shift+Tab moves to the buttons.
        terminal.attachCustomKeyEventHandler((event) => {
            if (event.key === "Tab" && event.shiftKey) {
                return false;
            }
            const key = event.key.toLowerCase();
            const control = event.ctrlKey && !event.altKey && !event.metaKey;
            return !(
                control &&
                (key === "v" || (key === "c" && terminal.hasSelection()))
            );
        });

        new ResizeObserver(fit).observe(outputEl);
        fit();
    }

    // Gives programs the size of the console, in characters.
    function fit() {
        screenEl.style.top = `${outputEl.offsetTop}px`;
        screenEl.style.height = `${outputEl.offsetHeight}px`;
        const size = fitAddon.proposeDimensions();
        if (
            size?.cols > 0 &&
            size.rows > 0 &&
            (size.cols !== terminal.cols || size.rows !== terminal.rows)
        ) {
            terminal.resize(size.cols, size.rows);
            shell?.resize(size.cols, size.rows);
        }
    }

    function write(data) {
        return new Promise((resolve) => terminal.write(data, resolve));
    }

    /* --------------------------------------------------------------------- */
    /* Output                                                                */
    /* --------------------------------------------------------------------- */

    /*
     * The part of the terminal that is shown in one element of the console:
     * from `column` in the row `start` on. Rows that have scrolled off the
     * terminal's screen can't change any more; `lines` still can.
     */
    let view = null;
    let renderFrame = null;

    function startView() {
        const start = terminal.registerMarker(0);
        const column = terminal.buffer.active.cursorX;
        view = start ? { start, column, element: null, lines: [] } : null;
    }

    function endView() {
        render();
        view?.start.dispose();
        view = null;
    }

    function renderSoon() {
        renderFrame ??= global.requestAnimationFrame(render);
    }

    // The text of a row in pieces of one style each, added to `pieces`.
    const cell = { current: undefined };
    function readRow(row, from, pieces) {
        const line = terminal.buffer.normal.getLine(row);
        let last = null;
        for (let column = from; column < line.length; column++) {
            cell.current = line.getCell(column, cell.current);
            const { current } = cell;
            if (current.getWidth() === 0) {
                continue; // the second half of a wide character
            }
            const style = current.isAttributeDefault() ? "" : cellStyle(current);
            if (last?.style !== style) {
                last = { style, text: "" };
                pieces.push(last);
            }
            last.text += current.getChars() || " ";
        }
    }

    function showLine(index, pieces) {
        const last = pieces.at(-1);
        if (last?.style === "") {
            last.text = last.text.trimEnd();
        }
        const key = JSON.stringify(pieces);
        let line = view.lines[index];
        if (!line) {
            line = { key: null, element: document.createElement("div") };
            line.element.className = "repl-row";
            view.element ??= api.addOutput();
            view.element.append(line.element);
            view.lines.push(line);
        }
        if (line.key !== key) {
            line.key = key;
            line.element.replaceChildren(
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
        }
    }

    function render() {
        global.cancelAnimationFrame(renderFrame);
        renderFrame = null;
        // The second screen, of full-screen programs, isn't part of this.
        if (!view || terminal.buffer.active.type === "alternate") {
            return;
        }

        const buffer = terminal.buffer.normal;
        const cursorRow = buffer.baseY + buffer.cursorY;
        let end = buffer.cursorX > 0 ? cursorRow : cursorRow - 1;
        for (let row = buffer.length - 1; row > end; row--) {
            if (buffer.getLine(row).translateToString(true)) {
                end = row;
            }
        }

        // Follow the output, unless the visitor scrolled up.
        const { scrollTop, scrollHeight, clientHeight } = outputEl;
        const following = scrollHeight - scrollTop - clientHeight < 8;

        let row = Math.max(view.start.line, 0);
        let { column } = view;
        if (column > 0 && row === end) {
            // Nothing yet after what the last command printed.
            const line = buffer.getLine(row);
            if (!line.translateToString(true, column)) {
                return;
            }
        }
        let count = 0;
        let settled = 0;
        let settledRow = row;
        while (row <= end) {
            // A line that didn't fit goes on in the next row. The console
            // does its own wrapping.
            const pieces = [];
            do {
                readRow(row, column, pieces);
                column = 0;
                row++;
            } while (buffer.getLine(row)?.isWrapped);
            showLine(count, pieces);
            count++;
            if (row <= buffer.baseY) {
                settled = count;
                settledRow = row;
            }
        }
        for (const line of view.lines.splice(count)) {
            line.element.remove();
        }
        if (settled > 0) {
            view.lines.splice(0, settled);
            view.start.dispose();
            view.start = terminal.registerMarker(settledRow - cursorRow);
            view.column = 0;
        }
        while (view.element?.childElementCount > MAX_LINES) {
            view.element.firstChild.remove();
        }

        if (following) {
            outputEl.scrollTop = outputEl.scrollHeight;
        }
    }

    /* --------------------------------------------------------------------- */
    /* Full-screen programs                                                  */
    /* --------------------------------------------------------------------- */

    // Some programs (vi) use the terminal's second screen. Others (top, less)
    // go to the top of the first one, but so does `clear`, for a moment.
    const SCREEN_DELAY_MS = 150;
    let screenTimer = null;
    let cleared = false;

    function screenShown() {
        return replEl.classList.contains("repl-has-screen");
    }

    function onCursorMove(params) {
        const home = (params[0] || 1) === 1 && (params[1] || 1) === 1;
        if (home && phase === "running" && !screenTimer) {
            screenTimer = setTimeout(showScreen, SCREEN_DELAY_MS);
        }
    }

    function onErase() {
        const { type, cursorX, cursorY } = terminal.buffer.active;
        if (type === "normal" && cursorX === 0 && cursorY === 0) {
            cleared = true;
        }
    }

    function showScreen() {
        if (screenShown()) {
            return;
        }
        replEl.classList.add("repl-has-screen");
        terminal.options.screenReaderMode = true;
        clearInput();
        if (TOUCH) {
            fitAboveKeyboard();
        } else {
            // Keys go to the program itself.
            inputEl.disabled = true;
            runButton.disabled = true;
            terminal.focus();
        }
    }

    function hideScreen() {
        clearTimeout(screenTimer);
        screenTimer = null;
        if (!screenShown()) {
            return;
        }
        replEl.classList.remove("repl-has-screen");
        terminal.options.screenReaderMode = false;
        clearInput();
        if (TOUCH) {
            fitAboveKeyboard();
        } else {
            inputEl.disabled = false;
            runButton.disabled = false;
            inputEl.focus();
        }
    }

    // While typing in a full-screen program on a touch screen, fit the
    // console above the on-screen keyboard.
    const KEYBOARD_GAP = 8;
    function fitAboveKeyboard() {
        const { visualViewport } = global;
        const page = document.documentElement;
        if (!screenShown() || document.activeElement !== inputEl) {
            outputEl.style.maxHeight = "";
            page.style.paddingBottom = "";
            return;
        }
        const { height, offsetTop } = visualViewport;
        const others = replEl.offsetHeight - outputEl.offsetHeight;
        outputEl.style.maxHeight = `${height - others - 2 * KEYBOARD_GAP}px`;
        // Lets the page scroll by what the keyboard covers.
        page.style.paddingBottom = `${page.clientHeight - height}px`;

        const { top, bottom } = replEl.getBoundingClientRect();
        if (top < offsetTop || bottom > offsetTop + height) {
            global.scrollBy(0, bottom + KEYBOARD_GAP - offsetTop - height);
        }
    }

    /* --------------------------------------------------------------------- */
    /* Shell                                                                 */
    /* --------------------------------------------------------------------- */

    const MAX_PROMPT_CHARS = TOUCH ? 16 : 32;
    const FIRST_PROMPT = "~ $";
    // What is entered while a program runs is for that program.
    const RUNNING_PROMPT = "…";
    const RUNNING_DELAY_MS = 300;

    let shell = null;
    // "ready" for a command, "starting" one, or "running" it.
    let phase = "starting";
    let settleCommand = null;
    let runningTimer = null;
    let prompt = { root: false, directory: undefined };

    // Resolves to true when the command is over, or to false if the shell is.
    function commandEnd() {
        return new Promise((resolve) => {
            settleCommand = (result) => {
                settleCommand = null;
                resolve(result);
            };
        });
    }

    function type(data) {
        shell?.write(data).catch(() => {});
    }

    function onMarker(data) {
        const [kind, sign, home, ...rest] = data.split(";");
        if (kind === "C") {
            // Its own screen starts here, empty.
            phase = "running";
            cleared = false;
            startView();
            runningTimer = setTimeout(() => {
                engine.prompt = RUNNING_PROMPT;
                promptEl.textContent = RUNNING_PROMPT;
            }, RUNNING_DELAY_MS);
        } else if (kind === "P" && phase !== "starting") {
            // The shell also prints its prompt again when it is resized.
            const directory = rest.join(";");
            prompt = { root: sign === "#", directory };
            engine.prompt = `${shortPath(directory, home)} ${sign}`;
            if (phase === "running") {
                finishCommand();
                settleCommand?.(true);
            }
        }
    }

    function shortPath(path, home) {
        const inHome = path === home || path.startsWith(`${home}/`);
        const text = inHome ? `~${path.slice(home.length)}` : path;
        return text.length > MAX_PROMPT_CHARS
            ? `…${text.slice(1 - MAX_PROMPT_CHARS)}`
            : text;
    }

    function finishCommand() {
        clearTimeout(runningTimer);
        if (cleared && !screenShown()) {
            api.clear();
            if (view?.element) {
                outputEl.append(view.element); // what came after `clear`
            }
        }
        hideScreen();
        endView();
        phase = "ready";
        startView(); // for background jobs
    }

    async function readShell(pty) {
        // A program that prints faster than the page can show has to wait.
        const reader = pty.output.getReader();
        let unshown = 0;
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                saveSoon();
                unshown += value.length;
                const shown = write(value).then(() => {
                    unshown -= value.length;
                });
                if (unshown > MAX_UNSHOWN_BYTES) {
                    await shown;
                    await nextFrame();
                }
            }
        } catch (error) {
            console.error(error);
        }
        await write("");
        shell = null;
        engine.prompt = FIRST_PROMPT;
        finishCommand();
        if (settleCommand) {
            settleCommand(false);
        } else {
            // It ended between commands.
            promptEl.textContent = engine.prompt;
            replacement = replaceShell(pty).catch((error) =>
                console.error(error),
            );
        }
    }

    async function startShell() {
        const { cols, rows } = terminal;
        shell = await machine.spawn(undefined, [], { cols, rows });
        const ready = commandEnd();
        phase = "running"; // until its first prompt
        readShell(shell);
        if (!(await Promise.race([ready, delay(START_TIMEOUT_MS)]))) {
            throw new Error("The shell didn't start");
        }
    }

    // After `exit` there is a new shell; after `poweroff`, no machine.
    let replacement = null;
    async function replaceShell(pty) {
        const end = await pty.ended.catch(() => null);
        if (end?.type !== "exit" && machine) {
            // `poweroff` ends the shell a moment before the machine.
            await Promise.race([
                machine.exited.catch(() => {}),
                delay(HALT_TIMEOUT_MS),
            ]);
        }
        if (resetting) {
            return;
        }
        if (machine) {
            await startShell();
            api.note("Session ended. This is a new one.");
        } else {
            api.note("Machine stopped. The next command starts it again.");
        }
    }

    // What `sh -n` reports when the input ends too early.
    const UNFINISHED_RE =
        /unexpected end of file|unterminated quoted string|EOF in backquote|missing '}'/;

    function checkSyntax(source) {
        return machine.exec("sh", ["-n"], { input: `${source}\n` });
    }

    async function isIncomplete(source) {
        if (!machine) {
            return false;
        }
        // An odd number of backslashes at the end continues the line, which
        // the shell accepts at the end of its input.
        if (/(?:^|[^\\])(?:\\\\)*\\$/.test(source)) {
            return true;
        }
        const { exitCode, stderr } = await checkSyntax(source);
        if (exitCode !== 0) {
            return UNFINISHED_RE.test(stderr);
        }
        // The shell also accepts a here-document that never ends. A stray
        // parenthesis after it is then part of its text, not an error.
        if (source.includes("<<")) {
            return (await checkSyntax(`${source}\n)`)).exitCode === 0;
        }
        return false;
    }

    async function runCommand(source) {
        // Either can have ended between commands.
        await replacement;
        if (!machine) {
            await bootMachine();
        }
        if (!shell) {
            await startShell();
        }

        const pty = shell;
        await machine.exec("sh", ["-c", 'cat > "$1"', "sh", INPUT_FILE], {
            input: `${source}\n`,
            user: "root",
        });
        endView();
        phase = "starting";
        const end = commandEnd();
        type(RUN_COMMAND);
        if (!(await end)) {
            await replaceShell(pty);
        }
    }

    /* --------------------------------------------------------------------- */
    /* Keys                                                                  */
    /* --------------------------------------------------------------------- */

    const ENTER = "\r";
    const BACKSPACE = "\x7f";
    const ESCAPE = "\x1b";
    const INTERRUPT = "\x03";
    const END_OF_INPUT = "\x04";
    const SUSPEND = "\x1a";
    const ARROWS = {
        ArrowUp: "A",
        ArrowDown: "B",
        ArrowRight: "C",
        ArrowLeft: "D",
    };
    // The buttons, as the keys they stand for.
    const BUTTON_KEYS = {
        esc: "Escape",
        tab: "Tab",
        up: "ArrowUp",
        down: "ArrowDown",
        left: "ArrowLeft",
        right: "ArrowRight",
    };

    function setInput(value) {
        inputEl.value = value;
        inputEl.dispatchEvent(new Event("input")); // the console resizes it
    }

    function interrupt() {
        if (phase === "ready") {
            setInput("");
        } else {
            type(INTERRUPT);
        }
    }

    // What a key sends to a full-screen program.
    function screenKey(key) {
        if (key in ARROWS) {
            const { applicationCursorKeysMode } = terminal.modes;
            return `${ESCAPE}${applicationCursorKeysMode ? "O" : "["}${ARROWS[key]}`;
        }
        return { Escape: ESCAPE, Tab: "\t" }[key];
    }

    // The keys that mean something else here than in the other consoles.
    let escaped = false;
    function onKey(event) {
        const { key } = event;
        const { value, selectionStart, selectionEnd } = inputEl;
        const running = phase !== "ready";
        const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
        const control = event.ctrlKey && !event.altKey && !event.metaKey;
        // Tab leaves the input after Escape, as in the other consoles.
        const leave = escaped;
        if (key !== "Shift") {
            escaped = key === "Escape";
        }

        if (control && key.toLowerCase() === "c") {
            if (
                selectionStart !== selectionEnd ||
                !global.getSelection().isCollapsed
            ) {
                return false; // copy
            }
            interrupt();
            return true;
        }
        if (control && key.toLowerCase() === "l") {
            clearButton.click();
            return true;
        }
        if (control && running && !value && /^[dz]$/i.test(key)) {
            type(key.toLowerCase() === "d" ? END_OF_INPUT : SUSPEND);
            return true;
        }
        if (key === "Tab" && plain && !event.shiftKey && !leave) {
            return onTab();
        }
        if (key === "Backspace" && plain && running && !value) {
            type(BACKSPACE); // text that Tab passed on
            return true;
        }
        return false;
    }

    function onTab() {
        const { value, selectionStart, selectionEnd } = inputEl;
        const line = value.slice(0, selectionStart).split("\n").at(-1);
        if (selectionStart !== selectionEnd || !line.trim()) {
            return false; // indent, or leave the input
        }
        if (phase === "ready") {
            complete().catch((error) => console.error(error));
        } else {
            // The program may know how to complete it.
            type(`${value.replaceAll("\n", ENTER)}\t`);
            setInput("");
        }
        return true;
    }

    function setUpKeys() {
        // Before the console's own handlers.
        inputEl.addEventListener(
            "keydown",
            (event) => {
                if (event.isComposing || event.keyCode === 229) {
                    return;
                }
                if (screenShown()) {
                    // The text itself is handled as it is entered.
                    event.stopImmediatePropagation();
                    const data =
                        event.key === "Backspace" && !inputEl.value
                            ? BACKSPACE
                            : screenKey(event.key);
                    if (data) {
                        event.preventDefault();
                        clearInput();
                        type(data);
                    }
                } else if (onKey(event)) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                }
            },
            true,
        );
        if (TOUCH) {
            setUpTouch();
        }
    }

    // What a full-screen program has got of the text in the input.
    let sent = "";

    function clearInput() {
        sent = "";
        setInput("");
    }

    // A full-screen program gets every change to the input at once. The
    // keyboard may also have replaced a word: delete back to the first
    // difference, and type the rest again.
    function onScreenInput(event) {
        if (!screenShown() || inputEl.value === sent) {
            return;
        }
        if (event.inputType === "insertLineBreak") {
            clearInput();
            type(ENTER);
            return;
        }
        const before = [...sent];
        const after = [...inputEl.value];
        let same = 0;
        while (same < before.length && before[same] === after[same]) {
            same++;
        }
        sent = inputEl.value;
        type(
            BACKSPACE.repeat(before.length - same) +
                after.slice(same).join("").replaceAll("\n", ENTER),
        );
        if (sent.includes("\n")) {
            clearInput();
        }
    }

    function setUpTouch() {
        inputEl.addEventListener("input", onScreenInput);
        formEl.addEventListener(
            "submit",
            (event) => {
                if (screenShown()) {
                    event.preventDefault();
                    event.stopImmediatePropagation();
                    clearInput();
                    type(ENTER);
                }
            },
            true,
        );

        for (const button of document.querySelectorAll("[data-key]")) {
            button.addEventListener("click", () => pressButton(button));
        }
        // Buttons must not take the focus: that would hide the keyboard.
        replEl.addEventListener("mousedown", (event) => {
            if (event.target.closest("[data-key], .repl-run")) {
                event.preventDefault();
            }
        });

        inputEl.addEventListener("focus", fitAboveKeyboard);
        inputEl.addEventListener("blur", fitAboveKeyboard);
        global.visualViewport.addEventListener("resize", fitAboveKeyboard);
        // xterm.js has an input of its own, which a tap would open.
        terminalEl.addEventListener("click", () => inputEl.focus());
    }

    function pressButton(button) {
        const key = BUTTON_KEYS[button.dataset.key];
        if (!key) {
            clearInput();
            type(INTERRUPT);
        } else if (!screenShown() && key === "Escape") {
            if (phase !== "ready") {
                type(ESCAPE);
            }
        } else if (!screenShown() && /Left|Right/.test(key)) {
            const step = key === "ArrowLeft" ? -1 : 1;
            const caret = Math.max(0, inputEl.selectionStart + step);
            inputEl.setSelectionRange(caret, caret);
        } else {
            inputEl.dispatchEvent(
                new KeyboardEvent("keydown", { key, cancelable: true }),
            );
        }
    }

    /* --------------------------------------------------------------------- */
    /* Completion                                                            */
    /* --------------------------------------------------------------------- */

    const MAX_CHOICES = 100;
    const WORD_RE = /(?:[^\s\\;|&<>()'"`=]|\\.)*$/;
    const COMMAND_RE = /(?:^|[;|&(\n`]|\b(?:sudo|then|do|else)\s)[ \t]*$/;

    async function listChoices(before, word) {
        const slash = word.lastIndexOf("/") + 1;
        if (slash === 0 && COMMAND_RE.test(before)) {
            const { stdout } = await machine.exec("sh", [
                "-c",
                'IFS=:; for d in $PATH; do ls -1 "$d"; done 2>/dev/null',
            ]);
            return { base: word, names: stdout.split("\n") };
        }

        const base = word.slice(slash);
        const inHome = word.startsWith("~/");
        const directory = inHome ? `.${word.slice(1, slash)}` : word.slice(0, slash);
        const { stdout } = await machine.exec(
            "ls",
            ["-1Ap", "--", directory || "."],
            {
                user: prompt.root ? "root" : undefined,
                cwd: inHome ? undefined : prompt.directory,
            },
        );
        const hidden = base.startsWith(".");
        const names = stdout
            .split("\n")
            .filter((name) => hidden || !name.startsWith("."));
        return { base, names };
    }

    async function complete() {
        const { value, selectionStart: caret } = inputEl;
        const [typed] = value.slice(0, caret).match(WORD_RE);
        const before = value.slice(0, caret - typed.length);
        const word = typed.replace(/\\(.)/g, "$1");

        const { base, names } = await listChoices(before, word);
        const choices = [...new Set(names)]
            .filter((name) => name && name.startsWith(base))
            .sort();
        if (choices.length === 0 || inputEl.value !== value) {
            return;
        }

        let common = choices[0];
        for (const choice of choices) {
            while (!choice.startsWith(common)) {
                common = common.slice(0, -1);
            }
        }
        let rest = common
            .slice(base.length)
            .replace(/[\s'"\\$&|;<>()*?[\]#~`!{}]/g, "\\$&");
        if (choices.length === 1 && !common.endsWith("/")) {
            rest += " ";
        }
        if (rest) {
            inputEl.setRangeText(rest, caret, caret, "end");
            inputEl.dispatchEvent(new Event("input"));
        } else if (choices.length > 1) {
            const more = choices.length - MAX_CHOICES;
            api.note(
                choices.slice(0, MAX_CHOICES).join("  ") +
                    (more > 0 ? `  … ${more} more` : ""),
            );
        }
    }

    /* --------------------------------------------------------------------- */
    /* Machine                                                               */
    /* --------------------------------------------------------------------- */

    let sdk = null;
    let sdkFailed = false;
    let imageUrl = null;
    let diskMode = null;
    let openElsewhere = false;
    let machine = null;
    let alpineVersion = null;
    let pastCommands = [];
    let resetting = false;

    function loadScript(url) {
        return new Promise((resolve, reject) => {
            const script = document.createElement("script");
            script.src = url;
            script.onload = resolve;
            script.onerror = () => reject(new Error(`Failed to load ${url}`));
            document.head.appendChild(script);
        });
    }

    async function loadTerminal() {
        for (const url of TERMINAL_URLS) {
            await loadScript(url);
        }
        setUpTerminal();
        setUpKeys();
    }

    async function loadSdk() {
        let module;
        try {
            module = await import(UNKERNEL_URL);
        } catch (error) {
            sdkFailed = true;
            throw error;
        }
        const support = await module.checkSupport();
        if (!support.ok) {
            engine.initErrorMessage =
                "Browser not supported. Use Chrome 137, Firefox 153, Safari 27 or later.";
            throw new Error(support.problems.join("\n"));
        }
        sdk = module;
    }

    async function loadImage() {
        // A new kernel must not get an old image from the browser's cache.
        await loadScript(`alpine.js?v=${UNKERNEL_VERSION}`);
        const response = await fetch(
            `data:application/octet-stream;base64,${global.ALPINE_IMAGE}`,
        );
        imageUrl = URL.createObjectURL(await response.blob());
        delete global.ALPINE_IMAGE;
    }

    // The files are kept in the browser. Only one tab at a time can have
    // them; another one works on a copy that is not kept.
    async function claimDisk() {
        // Without locks (plain http from another device) nothing is kept.
        const claimed = await new Promise((resolve) => {
            if (!navigator.locks) {
                resolve(null);
                return;
            }
            navigator.locks
                .request("linux-repl-disk", { ifAvailable: true }, (lock) => {
                    resolve(Boolean(lock));
                    return lock && new Promise(() => {}); // until the tab closes
                })
                .catch(() => resolve(null));
        });
        openElsewhere = claimed === false;
        diskMode = claimed ? "persistent" : "snapshot";
        resetButton.disabled = !claimed;

        if (claimed) {
            // Ask the browser not to delete the files when it needs space.
            // Firefox asks the visitor, so wait until they use the console.
            replEl.addEventListener(
                "keydown",
                () => navigator.storage?.persist?.().catch(() => {}),
                { capture: true, once: true },
            );
        }
    }

    // Says why files made now will be gone later; nothing if they are kept.
    async function storageProblem() {
        const base = await machine.exec("cat", ["/run/kw-base"]);
        if (!/^upper=data$/m.test(base.stdout)) {
            return (
                "Your system is damaged, so this is a temporary one. " +
                `Your files are in ${SAVED_HOME}`
            );
        }
        if (openElsewhere) {
            return "Linux is open in another tab. Files made here are not kept.";
        }
        // With and without a worker, respectively.
        const disks = machine.disks ?? machine.kernel.block.disks;
        if (disks.some((disk) => disk.notice)) {
            return "Files can't be saved in this browser. They are lost when you leave.";
        }
        return "";
    }

    async function bootMachine() {
        let saveFailed = false;
        const booted = await sdk.createKernel({
            log: (message) => console.debug(message),
            // In a worker, a busy machine leaves the page responsive.
            // Browsers don't start one for a page opened from disk.
            worker: global.location.protocol !== "file:",
            distro: { kind: "http", url: imageUrl },
            disks: [
                {
                    kind: "data",
                    template: "bundled",
                    mode: diskMode,
                    snapshotLimit: MAX_COPY_BYTES,
                },
            ],
            onDiskError: (index, error) => {
                console.error(error);
                if (!saveFailed) {
                    saveFailed = true;
                    const reason =
                        error?.name === "QuotaExceededError"
                            ? "Browser storage is full."
                            : "The browser failed to save files.";
                    api.write(`${reason} New files are not kept.\n`, "stderr");
                }
            },
            net: {
                kind: "net",
                backend: {
                    kind: "wisp",
                    servers: [NO_RELAY],
                    routes: { [APK_HOST]: APK_MIRROR },
                },
            },
        });
        for (const script of [PREPARE, SETUP]) {
            const { exitCode, stderr } = await booted.exec("sh", ["-c", script], {
                user: "root",
            });
            if (exitCode !== 0) {
                console.error("Setup failed:", stderr);
            }
        }
        machine = booted;
        const forget = () => {
            machine = null;
        };
        booted.exited.then(forget, forget);
    }

    // Linux takes seconds to write files to its disk, and the tab may be
    // closed by then. So they are saved whenever the output pauses.
    let saveTimer = null;
    function saveSoon() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            machine?.sync().catch(() => {});
        }, SAVE_DELAY_MS);
    }

    async function init() {
        if (sdkFailed) {
            // Browsers don't import a module again that failed to load.
            global.location.reload();
            await new Promise(() => {});
        }

        const steps = api.addSteps([
            `Download unkernel ${SHORT_VERSION} and xterm.js from cdn.jsdelivr.net`,
            "Download Alpine Linux (~4 MB)",
            "Download the kernel (~4.5 MB), then boot it",
            "Start a shell",
        ]);

        api.activate(steps[0]);
        if (!terminal) {
            await loadTerminal();
        }
        if (!sdk) {
            await loadSdk();
        }
        api.complete(steps[0], `Downloaded unkernel ${SHORT_VERSION} and xterm.js`);

        api.activate(steps[1]);
        if (!imageUrl) {
            await loadImage();
        }
        api.complete(steps[1], "Downloaded Alpine Linux");

        api.activate(steps[2]);
        if (!diskMode) {
            await claimDisk();
        }
        if (!resetButton.disabled) {
            engine.initErrorMessage =
                "Couldn't start Linux. Try again, or reset to start over.";
        }
        if (!machine) {
            await bootMachine();
        }
        api.complete(steps[2], "Downloaded and booted the kernel");

        api.activate(steps[3]);
        await startShell();
        const [release, past, problem] = await Promise.all([
            machine.exec("cat", ["/etc/alpine-release"]),
            machine.exec("sh", ["-c", "tail -n 100 ~/.ash_history"]),
            storageProblem(),
        ]);
        alpineVersion = release.stdout.trim();
        pastCommands = past.stdout.split("\n").filter(Boolean);
        api.complete(steps[3], "Started a shell");
        if (problem) {
            api.write(`${problem}\n`, "stderr");
        }
    }

    async function reset() {
        if (!global.confirm("Delete all files and packages, and start over?")) {
            return;
        }
        resetting = true;
        resetButton.disabled = true;
        inputEl.disabled = true;
        runButton.disabled = true;
        replEl.dataset.state = "initialising";
        api.note("Deleting all files and packages…");
        try {
            const { exited } = machine ?? {};
            machine?.stop();
            await exited?.catch(() => {});
            await sdk.resetDataDisk();
            global.location.reload();
        } catch (error) {
            console.error(error);
            replEl.dataset.state = "error";
            api.write("Couldn't delete them. Reload the page to try again.\n", "stderr");
        }
    }

    resetButton.addEventListener("click", reset);

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    const engine = {
        prompt: FIRST_PROMPT,
        continuationPrompt: ">",
        inputLabel: "Shell command",
        indentAfter: /(?:(?:^|[\s;])(?:then|do|else)|\bcase\s.*\sin|[{(])[ \t]*$/,
        placeholder: "Initialising Linux…",
        unavailablePlaceholder: "Linux unavailable",
        initTitle: "unkernel initialisation",
        initErrorMessage:
            "Couldn't start Linux. Check your connection and try again.",
        clearNote:
            "Console cleared. Files and variables from this session are still there.",
        meta: 'built with <a href="https://github.com/pithings/unkernel" target="_blank" rel="noopener noreferrer">unkernel</a> <span class="repl-sep" aria-hidden="true">·</span> runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',

        init(consoleApi) {
            api = consoleApi;
            return init();
        },

        isIncomplete,

        async submit(source) {
            await runCommand(source);
            return {};
        },

        input(text) {
            type(text.replaceAll("\n", ENTER) + ENTER);
        },

        history() {
            return pastCommands;
        },

        welcome() {
            return [
                `unkernel ${SHORT_VERSION} · Alpine Linux ${alpineVersion} ready. Use `,
                { code: "apk add <package>" },
                " for packages.",
            ];
        },
    };

    global.createReplConsole(engine);
})(window);
