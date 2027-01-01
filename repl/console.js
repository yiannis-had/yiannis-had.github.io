/*
 * The console that all REPLs share: Repl.createConsole(engine).
 *
 * It fills the page's one element, <section id="repl">, and owns everything
 * in it: the markup, the state, the keys, the layout and the panel behind
 * "more". An engine owns its runtime and nothing else. It touches the page
 * only through `ui` and through the elements that `ui` gives it.
 *
 * ENGINE: what a REPL provides. Members marked ? are optional.
 *
 *   name                "python". Shown in the toolbar, with a capital in
 *                       messages, and the start of what is stored under it.
 *   prompt, continuationPrompt
 *                       At the start. ui.setPrompt() changes them.
 *   inputLabel          Accessible name of the input: "Python code".
 *   indentAfter         Regex. A new line after a match is indented one level
 *                       more.
 *   downloadSize        "about 6 MB". What a first visit downloads.
 *   clearNote           Shown after clearing: what is still there.
 *   restartNote         Shown with "Restart", which reloads the page: what is
 *                       kept and what is lost. Read each time the panel opens.
 *   meta                Footer markup. A constant of ours: it is not escaped.
 *   keys                The key row on touch screens, after tab, arrows and
 *                       Ctrl+C. A string is typed. { label, key, ctrl? } is
 *                       pressed, such as { label: "ctrl+d", key: "d", ctrl:
 *                       true }. { label: "ctrl", holds: true } makes the next
 *                       key one with Ctrl, also from the on-screen keyboard.
 *                       Only what is hard to reach on a phone: nothing from
 *                       the first page of symbols of its keyboard.
 *   exit                The command that Ctrl+D runs when the input is empty.
 *   examples            [text]. Offered under the welcome line. A click puts
 *                       one into the input, and never runs it.
 *   help                [[keys, what they do]]. Rows of the panel, after the
 *                       console's own. One for the same keys replaces it.
 *   actions             [{ label, detail?, run(), danger? }]. Entries of the
 *                       panel, read each time it opens. Usable in every state,
 *                       also while a command runs and after a failed start,
 *                       but one at a time. Until run() is over, no command
 *                       starts.
 *                       detail: a dim line under the label.
 *                       run(): may be async. Called right from the click, so
 *                       it can pick files. A rejection is shown as an error.
 *                       danger: for what can't be undone. The question to ask
 *                       first, which names what goes: "Delete all files
 *                       (23 MB)? This can't be undone." Or a function that
 *                       returns it, which may be async. These come last, in
 *                       the colour of errors.
 *
 *   start(ui)           Async. Loads the runtime. Called once, which on a
 *                       first visit on a phone is after a tap on "start". A
 *                       rejection shows an error with a button that reloads
 *                       the page, so nothing has to be tried twice here. Its
 *                       `advice` property, if any, replaces the usual "Check
 *                       your connection and try again."
 *   welcome()           [string or { code }]. The first line. Called once,
 *                       after start().
 *   isIncomplete?(source, { explicit })
 *                       May be async. True if source needs another line, or a
 *                       text for the visitor that says why. The only place
 *                       that decides this: run() is never asked.
 *                       Called before anything is shown, while the visitor
 *                       may go on typing. explicit: from the run button or
 *                       Ctrl+Enter, so don't wait for a blank line, only for
 *                       what can't run yet. If it rejects, source runs, so
 *                       that its error is seen.
 *   run(source)         Async. Runs a command and resolves, to nothing, when
 *                       it is over. Never called while another one runs. An
 *                       error in the command is output: use ui.write(). A
 *                       rejection is a fault of ours; its message is shown.
 *   interrupt?()        Stop the running command, or the running action. Its
 *                       result is ignored. run() must still settle. Called
 *                       again if the visitor presses again.
 *   complete?(text, caret)
 *                       Async. For Tab after some text, while no command
 *                       runs. Resolves to { insert, choices }: insert is typed
 *                       at the caret or, if empty, the choices are listed.
 *                       Null means there is nothing to complete here, and Tab
 *                       indents. Dropped if the input has changed meanwhile.
 *                       Repl.completeName() makes one from a list of names.
 *   addFiles?(files)    Async. Takes files that were dropped on the console, at
 *                       any time that an action can run. A rejection is shown
 *                       as an error.
 *   history?()          Commands of earlier visits, oldest first, for engines
 *                       that keep them themselves. Called once, after start().
 *                       Without it the console keeps the history.
 *
 * UI: what start() gets. Usable at any time after that.
 *
 *   write(text, kind)   Output. kind: "stdout" (default), "stderr", "notice",
 *                       or "table", which never wraps and scrolls sideways by
 *                       itself; each call is a table of its own. Written to the
 *                       page once a frame, and when the command is over.
 *                       Escape sequences are not interpreted.
 *   remainingOutput()   Characters that the running command can still write.
 *                       Of what goes beyond that, write() shows only the end,
 *                       when the command is over. So always write errors.
 *   markTruncated()     Says that text is missing, if you leave some out.
 *   note(text)          A dim line. Not output: not counted, not copied.
 *   addOutput()         Returns an element for the engine to fill, below what
 *                       was written so far. Not counted: limit it yourself. It
 *                       has the console's font and colours. If the visitor
 *                       clears the output while the command runs, it is
 *                       emptied but stays in the page, so before you change a
 *                       child, check that it is still there. A child with
 *                       the class "repl-note" looks like note() and isn't
 *                       copied either.
 *   follow()            Call it after changing such an element. Scrolls down,
 *                       unless the visitor has scrolled up.
 *   clear()             Clears the output, for a command that does that.
 *                       Elements from addOutput() of the running command stay
 *                       as they are.
 *   steps(texts)        Adds lines to the log of the start and returns a handle
 *                       for each: start(); progress(text), such as "5.1 MB";
 *                       done(text?), with a new text if you like. If an earlier
 *                       list is unfinished, its running step is marked as
 *                       failed and the ones after it go.
 *   setPrompt(prompt, continuationPrompt?)
 *                       Shown at once, or when the running command is over.
 *   suggest(text)       Puts text into the input, for the visitor to run.
 *   takeInput(reader)   Call it when the running command starts to read input,
 *                       and again when something below changes. Until
 *                       takeInput(null), or the end of the command, what the
 *                       visitor enters goes to reader.onText(text), without
 *                       the final line break, instead of waiting for its turn.
 *                       It isn't shown, so show it if the program doesn't. What was entered
 *                       before the call is put aside, and runs as a command
 *                       after this one. While it takes input, Enter sends it
 *                       on touch screens too.
 *                       All of these are optional:
 *                         asks       The program waits for input now. Then the
 *                                    button sends, also an empty line. Else it
 *                                    stops the command while nothing is typed.
 *                         history    From Repl.createHistory(): earlier lines
 *                                    for Up, and what is entered is added. Not
 *                                    for passwords. Without it nothing is kept.
 *                         isSecret   Show dots instead of what is typed.
 *                         name       The program, for the toolbar.
 *                         leave      The keys that leave it while it is a
 *                                    full-screen one: "Ctrl+X".
 *                         onKey(key, { ctrl, text })
 *                                    Is asked about Ctrl with any key but C
 *                                    and L, and about every other key that
 *                                    isn't text or Enter. key is a
 *                                    KeyboardEvent.key: "d", "Tab",
 *                                    "Backspace". text is what is in the
 *                                    input. Return true to take both the key
 *                                    and the text, else the key does what it
 *                                    always does.
 *   commandHistory      The history of the console's own commands, for a
 *                       reader that takes the same ones.
 *   addScreen(screen)   Once, in start(): a place for full-screen programs.
 *                       screen = { element, focus(), key(key, { ctrl }),
 *                       edit(removed, text), close() }. The element is put
 *                       over the output, hidden, but laid out, so that it can
 *                       be measured. close() is the stop button's while a
 *                       program is shown: most of them ignore Ctrl+C. It ends
 *                       the program, and asks first if something may be lost.
 *   showScreen(), hideScreen()
 *                       On a computer focus() is called, and the element
 *                       handles its own keys. On touch screens the input keeps
 *                       the focus, and its changes arrive as edit(): delete
 *                       `removed` characters, then type `text`, where "\n" is
 *                       Enter. In both cases key() gets keys from elsewhere,
 *                       such as Enter or the key row; return true if it was
 *                       one. A command that ends hides the screen.
 *   isTouch()           Is the main pointer a finger? Ask when you need it:
 *                       it changes when a laptop becomes a tablet.
 *   onResize(fn)        Calls fn() when the output area or the text size has
 *                       changed. Not called at first.
 *   reload()            Reloads the page, also while a command runs. Otherwise
 *                       the browser asks the visitor first.
 *   died(message)       The runtime is gone. Ends the running command, whose
 *                       promise may stay pending, and offers a restart.
 *                       message: what happened and what is lost.
 *
 * STATE: in data-state on the section, and as a word in the toolbar.
 *
 *   waiting   nothing is downloaded yet; the run button starts it
 *   loading   start() is running; the input can be used already
 *   ready     a command can run
 *   running   a command is running
 *   error     start() failed or the runtime died; a button reloads the page
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});
    const { settings } = Repl;

    // Quicker commands than this don't make the console flicker.
    const SLOW_MS = 300;
    // The run button becomes the stop or send button under the visitor's
    // finger. For this long a second tap does nothing.
    const SECOND_TAP_MS = 500;
    const KEY_REPEAT_DELAY_MS = 400;
    const KEY_REPEAT_MS = 60;
    const MAX_CHOICES = 100;

    const MIN_TEXT_PX = 10;
    const MAX_TEXT_PX = 20;

    const WIDTH_STEP_PX = 32;

    // A prompt longer than this gets a line of its own on narrow screens.
    const SHORT_PROMPT_CHARS = 5;

    const RUN_ANYWAY = {
        keyboard: "run it as it is with Ctrl+Enter. Ctrl+C drops it.",
        touch: "tap run again to run it as it is.",
    };

    const MODIFIER_KEYS = ["Shift", "Control", "Alt", "Meta", "CapsLock"];

    // With Ctrl, as in a shell. Ctrl+A is left to the browser, which selects
    // everything, and Ctrl+W can't be had: it closes the tab.
    const LINE_KEYS = ["e", "u", "k"];

    const STATE_WORDS = {
        waiting: "not started",
        loading: "loading",
        ready: "ready",
        running: "running",
        error: "stopped",
    };

    // Keys that touch keyboards don't have, for every REPL.
    const COMMON_KEYS = [
        { label: "tab", key: "Tab" },
        { label: "←", key: "ArrowLeft", name: "left" },
        { label: "↓", key: "ArrowDown", name: "down" },
        { label: "↑", key: "ArrowUp", name: "up" },
        { label: "→", key: "ArrowRight", name: "right" },
        { label: "ctrl+c", key: "c", ctrl: true },
    ];

    // spellcheck="false" also keeps Safari from typing curly quotes.
    const markup = (engine) => `
        <div class="repl-console">
            <div class="repl-toolbar">
                <p class="repl-state">
                    <span class="repl-dot" aria-hidden="true"></span>
                    ${engine.name}
                    <span id="repl-state" class="repl-state-word"></span>
                </p>
                <button id="repl-clear" class="repl-button" type="button">clear</button>
                <button id="repl-more" class="repl-button" type="button" aria-haspopup="dialog">more</button>
            </div>
            <div id="repl-view" class="repl-view">
                <div id="repl-output" class="repl-output" role="log" aria-live="off" aria-label="Output" tabindex="0"></div>
                <button id="repl-jump" class="repl-jump" type="button" hidden>new output ↓</button>
            </div>
            <div class="repl-entry">
                <div id="repl-keys" class="repl-keys" role="group" aria-label="Keys"></div>
                <form id="repl-form" class="repl-form">
                    <span id="repl-prompt" class="repl-prompt" aria-hidden="true"></span>
                    <textarea
                        id="repl-input"
                        class="repl-input"
                        rows="1"
                        spellcheck="false"
                        autocapitalize="off"
                        autocomplete="off"
                        autocorrect="off"
                        aria-label="${engine.inputLabel}"
                        aria-describedby="repl-hint"
                    ></textarea>
                    <button id="repl-run" class="repl-run" type="submit">run</button>
                </form>
            </div>
        </div>
        <div
            id="repl-width"
            class="repl-width"
            role="separator"
            aria-orientation="vertical"
            aria-label="Console width"
            title="Drag to resize, double-click to reset"
            tabindex="0"
        ></div>
        <div class="repl-foot">
            <p id="repl-meta">${engine.meta}</p>
            <p id="repl-hint" class="repl-hint"></p>
        </div>
        <p id="repl-status" class="repl-unseen" role="status"></p>
        <dialog id="repl-panel" class="repl-panel" aria-label="More">
            <div class="repl-panel-body" tabindex="-1">
                <button id="repl-close" class="repl-button" type="button">close</button>
                <h2>This session</h2>
                <div id="repl-actions"></div>
                <h2>Settings</h2>
                <div class="repl-setting">
                    Text size
                    <span class="repl-stepper">
                        <button id="repl-smaller" class="repl-button" type="button" aria-label="Smaller text">−</button>
                        <output id="repl-text-size"></output>
                        <button id="repl-larger" class="repl-button" type="button" aria-label="Larger text">+</button>
                    </span>
                </div>
                <label class="repl-setting">Wrap long lines <input id="repl-wrap" type="checkbox" /></label>
                <label class="repl-setting">Enter runs the command <input id="repl-enter-runs" type="checkbox" /></label>
                <label class="repl-setting">Keep history on this device <input id="repl-keep-history" type="checkbox" /></label>
                <h2 id="repl-help-title"></h2>
                <dl id="repl-help" class="repl-help"></dl>
            </div>
        </dialog>`;

    // Keeps --visible-top and --visible-height, which the page is laid out by,
    // to what the on-screen keyboard leaves. Browsers don't resize the page
    // for it. iOS may also move it, hence the top.
    function trackVisibleArea() {
        const { visualViewport } = global;
        const { style } = document.documentElement;
        const update = () => {
            const { height, offsetTop, scale } = visualViewport;
            // Zooming in also shows less of the page, on purpose.
            if (scale < 1.01) {
                style.setProperty("--visible-top", `${offsetTop}px`);
                style.setProperty("--visible-height", `${height}px`);
            }
        };
        visualViewport.addEventListener("resize", update);
        visualViewport.addEventListener("scroll", update);
        update();
    }

    // The handle at the right edge. The CSS has the limits, and hides the
    // handle where the console has no room to grow.
    // onDone() is called after the mouse has moved it.
    function setUpWidth(handle, container, onDone) {
        function setWidth(width) {
            container.style.setProperty("--console-width", width && `${width}px`);
            describeWidth();
        }

        // In percent of the window, for screen readers.
        function describeWidth() {
            const share = container.offsetWidth / global.innerWidth;
            handle.setAttribute("aria-valuenow", Math.round(100 * share));
        }

        function choose(width) {
            setWidth(width);
            settings.set("width", width && container.offsetWidth);
        }

        handle.addEventListener("pointerdown", (down) => {
            if (down.button !== 0) {
                return;
            }
            const width = container.offsetWidth;
            handle.setPointerCapture(down.pointerId);
            handle.onpointermove = (move) => {
                // Twice, so that the edge stays under the pointer while the
                // page stays centred.
                choose(width + 2 * (move.clientX - down.clientX));
            };
        });
        handle.addEventListener("lostpointercapture", () => {
            handle.onpointermove = null;
            onDone();
        });
        handle.addEventListener("dblclick", () => choose(null));
        handle.addEventListener("focus", describeWidth);
        handle.addEventListener("keydown", ({ key }) => {
            if (key === "ArrowLeft") {
                choose(container.offsetWidth - WIDTH_STEP_PX);
            } else if (key === "ArrowRight") {
                choose(container.offsetWidth + WIDTH_STEP_PX);
            } else if (key === "Enter") {
                choose(null);
            }
        });
        setWidth(settings.get("width", null));
    }

    function createKbd(keys) {
        const node = document.createElement("kbd");
        node.textContent = keys;
        return node;
    }

    Repl.createConsole = function createConsole(engine) {
        const element = (name) => document.getElementById(`repl-${name}`);

        const replEl = document.getElementById("repl");
        replEl.innerHTML = markup(engine);
        const outputEl = element("output");
        const inputEl = element("input");
        const runButton = element("run");
        const clearButton = element("clear");
        const panelEl = element("panel");

        const title = engine.name[0].toUpperCase() + engine.name.slice(1);
        const historyName = `${engine.name}.history`;
        const draftName = `${engine.name}.draft`;
        const startedName = `${engine.name}.started`;

        const touch = global.matchMedia("(pointer: coarse)");
        const isTouch = () => touch.matches;
        const enterRuns = () => settings.get("enterRuns", !isTouch());
        const keepsHistory = () => settings.get("keepHistory", true);

        const editor = Repl.createEditor(inputEl, {
            indentAfter: engine.indentAfter,
            onChange: onInputChange,
        });
        const output = Repl.createOutput(outputEl, {
            jumpButton: element("jump"),
            onReuse: suggest,
        });

        /* ------------------------------------------------------------------ */
        /* State                                                               */
        /* ------------------------------------------------------------------ */

        let state = "loading";
        // An action of the panel is running.
        let acting = false;
        // While the engine is asked whether the input needs another line: an
        // object of that check's own, since it may be cancelled meanwhile.
        let checking = null;
        // A command or an action has run for long enough to show it.
        let slow = false;
        let slowTimer = 0;
        // When a command was started, and when a program was sent something.
        let startedAt = 0;
        let sentAt = 0;

        let { prompt, continuationPrompt } = engine;
        let continuation = false;

        // What takes the input of the running command: see ui.takeInput().
        let reader = null;
        // For a reader without one.
        const noHistory = Repl.createHistory();
        // Of the commands themselves.
        let commands = Repl.createHistory();

        // Ctrl+R came with an empty input: what is typed now is searched for.
        // "failed" if nothing has that.
        let searching = false;

        // The ctrl key of the key row is waiting for the next key.
        let holdsCtrl = false;
        // How long the text was before the last change.
        let lastLength = 0;

        // Ends the state "waiting".
        let startNow = null;

        let screen = null;
        let screenShown = false;
        // What the program on the screen has got of the text in the input.
        let screenText = "";

        const isWorking = () =>
            state === "running" || (acting && state === "ready");
        const mayRun = () => state === "ready" && !checking && !acting;
        const maySend = () => state === "running" && (reader || screenShown);
        const isAsked = () =>
            state === "running" && !screenShown && Boolean(reader?.asks);
        // An answer to a program is one line, whatever Enter does otherwise.
        const enterSends = () => enterRuns() || maySend();

        function setState(next) {
            state = next;
            searching = false;
            stateChanged();
        }

        function setActing(next) {
            acting = next;
            stateChanged();
        }

        function stateChanged() {
            if (!isWorking()) {
                clearTimeout(slowTimer);
                slowTimer = 0;
                slow = false;
            } else {
                slowTimer ||= setTimeout(() => {
                    slow = true;
                    showState();
                }, SLOW_MS);
            }
            showState();
        }

        // Everything that depends on the state is set here and in showInput().
        function showState() {
            replEl.dataset.state = state;
            replEl.toggleAttribute("data-busy", slow || state === "loading");
            if (slow || !isWorking()) {
                element("state").textContent = slow
                    ? `${STATE_WORDS.running} ${reader?.name ?? ""}`
                    : STATE_WORDS[state];
            }
            replEl.toggleAttribute("data-secret", Boolean(reader?.isSecret));
            replEl.toggleAttribute("data-screen", screenShown);
            // On a computer the keys go to the program itself.
            inputEl.disabled = screenShown && !isTouch();
            inputEl.enterKeyHint = enterSends() ? "send" : "enter";
            clearButton.disabled = state !== "ready" && state !== "running";
            element("newline").hidden = !enterRuns();
            // A program that runs, or the text in an editor, would be lost.
            global.onbeforeunload =
                slow && state === "running"
                    ? (event) => event.preventDefault()
                    : null;
            showInput();
        }

        // What also depends on the input. While a quick command runs, nothing
        // changes.
        function showInput() {
            if (screenShown) {
                runButton.textContent = "close";
            } else if (isAsked() || (maySend() && editor.value)) {
                runButton.textContent = "send";
            } else if (!isWorking()) {
                runButton.textContent = "run";
            } else if (slow) {
                runButton.textContent = engine.interrupt ? "stop" : "run";
            }
            if (state === "waiting") {
                runButton.textContent = "start";
            }
            runButton.disabled = isWorking()
                ? !engine.interrupt && !maySend()
                : state !== "ready" && state !== "waiting";

            const text =
                searching ? (searching === "failed" ? "not found:" : "find:")
                : slow ? (isAsked() ? "›" : "…")
                : continuation ? continuationPrompt
                : prompt;
            element("prompt").textContent = text;
            element("form").toggleAttribute(
                "data-long-prompt",
                text.length > SHORT_PROMPT_CHARS,
            );
            showHints();
        }

        let shownHints = "";

        function showHints() {
            const next = hints();
            if (String(next) === shownHints) {
                return;
            }
            shownHints = String(next);
            element("hint").replaceChildren(
                ...next.map(([keys, effect]) => {
                    const hint = document.createElement("span");
                    hint.append(createKbd(keys), ` ${effect}`);
                    return hint;
                }),
            );
        }

        function hints() {
            if (screenShown) {
                const { leave, name } = reader ?? {};
                return leave ? [[leave, `leaves ${name}`]] : [];
            }
            // A touch screen has buttons for everything else.
            if (isTouch()) {
                return [];
            }
            if (searching) {
                return [["Enter", "finds"], ["Ctrl+R", "finds an older one"], ["Esc", "cancels"]];
            }
            if (slow) {
                return [
                    ...(maySend() ? [["Enter", "sends what you type"]] : []),
                    ...(engine.interrupt ? [["Ctrl+C", "stops the command"]] : []),
                ];
            }
            // Enter in the middle adds a line.
            return enterRuns() && !editor.value.includes("\n")
                ? [["Enter", "runs"], ["Shift+Enter", "new line"], ["↑ ↓", "history"]]
                : [["Enter", "new line"], ["Ctrl+Enter", "runs"]];
        }

        // Read out by screen readers. The output itself isn't: it can be long.
        function announce(text) {
            element("status").textContent = text;
        }

        /* ------------------------------------------------------------------ */
        /* Focus                                                               */
        /* ------------------------------------------------------------------ */

        function focusInput() {
            if (screenShown && !isTouch()) {
                screen.focus();
            } else {
                inputEl.focus({ preventScroll: true });
            }
        }

        // On touch screens the focus stays where it is: moving it would open
        // the on-screen keyboard over the output.
        function returnToInput() {
            const { activeElement } = document;
            if (
                !isTouch() &&
                (activeElement === document.body || activeElement === runButton) &&
                document.getSelection().isCollapsed
            ) {
                focusInput();
            }
        }

        // Buttons don't take the focus, so the on-screen keyboard stays as it
        // is and typing goes on.
        replEl.addEventListener("mousedown", (event) => {
            if (event.target.closest("button")) {
                event.preventDefault();
            }
        });

        // A click on the console is a click into the input, but not a tap,
        // which would open the on-screen keyboard. A tap next to the input
        // means it, and so does one on a full-screen program.
        replEl.addEventListener("click", ({ target, pointerType }) => {
            const meant =
                (pointerType !== "touch" && !isTouch()) ||
                target.closest(".repl-form") ||
                (screenShown && target.closest(".repl-view"));
            if (
                meant &&
                document.getSelection().isCollapsed &&
                target !== inputEl &&
                !target.closest("a, button, dialog, .repl-width")
            ) {
                focusInput();
            }
        });

        /* ------------------------------------------------------------------ */
        /* Running commands                                                    */
        /* ------------------------------------------------------------------ */

        // The input up to an Enter that has to wait its turn.
        let typedAhead = null;
        // The same, once the running command takes the input for itself.
        let putAside = "";
        // Says that the input is unfinished, until something runs or the
        // visitor empties the input.
        let unfinishedNote = null;
        // The visitor has tried to stop the running command.
        let stopped = false;
        // Settles when the runtime is gone, since its promises may not.
        let endRun;
        const death = new Promise((resolve) => {
            endRun = resolve;
        });

        // Enter, the run button, or Ctrl+Enter, which are explicit.
        function enter({ explicit = false } = {}) {
            if (screenShown) {
                pressOnScreen("Enter");
            } else if (maySend()) {
                send();
            } else if (mayRun()) {
                submit({ explicit }).catch(console.error);
            } else if (state === "waiting") {
                typeAhead(); // runs once it has started
                startNow();
            } else if (state !== "error") {
                typeAhead();
            }
        }

        function send() {
            const text = editor.value.replace(/\n$/, "");
            sentAt = performance.now();
            if (text.trim()) {
                reader.history?.add(text);
            }
            editor.erase();
            reader.onText(text);
        }

        // As in a terminal, what is typed while a command runs comes next. It
        // stays in the input until then, and can still be changed.
        function typeAhead() {
            if (editor.value.trim()) {
                editor.moveToEnd();
                typedAhead = editor.value;
                editor.newline();
            }
        }

        // The program must not get what was entered as a command. What was
        // typed after that Enter stays.
        function putTypedAheadAside() {
            const { value } = editor;
            if (typedAhead && value.startsWith(typedAhead)) {
                putAside = typedAhead;
                const rest = afterSource(value, typedAhead);
                editor.erase();
                editor.insert(rest);
            }
            typedAhead = null;
        }

        // It runs next, unless the visitor has pressed Ctrl+C.
        function bringTypedAheadBack({ runs }) {
            const source = putAside;
            putAside = "";
            if (source) {
                const { value } = editor;
                editor.setText(value ? `${source}\n${value}` : source);
                typedAhead = runs ? source : null;
            }
        }

        // What follows source in text, without the line break in between.
        function afterSource(text, source) {
            return text.startsWith(source)
                ? text.slice(source.length).replace(/^\n[ \t]*/, "")
                : text;
        }

        function runTypedAhead() {
            const source = typedAhead;
            if (source && mayRun()) {
                typedAhead = null;
                if (editor.value.startsWith(source)) {
                    submit({ source }).catch(console.error);
                }
            }
        }

        async function isIncomplete(source, explicit) {
            // Once the visitor was told, run it as it is, to show what is wrong.
            if (explicit && unfinishedNote) {
                return false;
            }
            try {
                return await engine.isIncomplete?.(source, { explicit });
            } catch (error) {
                console.error(error);
                return false;
            }
        }

        // Runs what is in the input, or only its start: source, which an Enter
        // that had to wait has put a line break after.
        async function submit({ explicit = false, source = editor.value }) {
            if (!source.trim()) {
                editor.setText("");
                return;
            }

            // The visitor may type on during the check. Keep that apart by
            // having it follow the source.
            const { caret } = editor;
            editor.moveToEnd();
            const check = {};
            checking = check;
            const incomplete = await isIncomplete(source, explicit);
            if (checking !== check) {
                return; // Ctrl+C
            }
            checking = null;
            if (!mayRun()) {
                typedAhead ??= source; // an action of the panel has started
                return;
            }

            if (incomplete) {
                const isBlank = !source.slice(source.lastIndexOf("\n") + 1).trim();
                if (typeof incomplete === "string") {
                    unfinishedNote ??= output.note(incomplete);
                } else if (explicit || isBlank) {
                    unfinishedNote ??= output.note(
                        `This isn't finished yet. Add the rest, or ${RUN_ANYWAY[isTouch() ? "touch" : "keyboard"]}`,
                    );
                }
                addLine(source, explicit ? source.length : caret);
                runTypedAhead();
                return;
            }

            typedAhead = typedAhead && afterSource(typedAhead, source);
            const { value } = editor;
            const rest = afterSource(value, source);
            editor.replace(0, value.length - rest.length, "");
            editor.moveToEnd();
            await run(source);
        }

        // Adds the line that source needs, before what was typed since.
        function addLine(source, at) {
            const { length } = editor.value;
            if (editor.value[source.length] !== "\n") {
                editor.newline(at);
                const added = editor.value.length - length;
                typedAhead =
                    typedAhead &&
                    editor.value.slice(0, typedAhead.length + added);
            }
            if (length > source.length) {
                editor.moveToEnd();
            }
            continuation = true;
            showInput();
        }

        async function run(source, { remembers = true } = {}) {
            dropUnfinishedNote();
            if (remembers) {
                editor.remember(source);
            }
            if (remembers && !engine.history && keepsHistory()) {
                // Another tab may have added to it.
                const stored = settings.get(historyName, []);
                settings.set(historyName, Repl.addToHistory(stored, source));
            }

            output.startCommand(source, prompt, continuationPrompt);
            continuation = false;
            announce("");
            startedAt = performance.now();
            stopped = false;
            setState("running");
            try {
                await Promise.race([engine.run(source), death]);
            } catch (error) {
                showError(error);
            }
            ui.takeInput(null);
            ui.hideScreen();
            const problem = output.endCommand();
            if (state === "running") {
                setState("ready");
                announce(problem || "done");
            }
            bringTypedAheadBack({ runs: !stopped });
            returnToInput();
            runTypedAhead();
        }

        function useCommands(lines) {
            commands = Repl.createHistory(lines);
            editor.useHistory(commands);
        }

        function dropUnfinishedNote() {
            unfinishedNote?.remove();
            unfinishedNote = null;
        }

        function showError(error) {
            console.error(error);
            output.write(`${error?.message || error}\n`, "stderr");
        }

        // Ctrl+C or the stop button.
        function interrupt() {
            if (searching) {
                searching = false;
                editor.setText("");
                showInput();
                return;
            }
            typedAhead = null;
            checking = null;
            stopped = true;
            if (isWorking()) {
                if (reader && !screenShown) {
                    editor.erase(); // as the program does with its line
                }
                engine.interrupt?.();
                return;
            }
            if (state === "ready") {
                output.addCancelled(editor.value, prompt, continuationPrompt);
            }
            continuation = false;
            editor.setText("");
            showInput();
        }

        // Ctrl+D, when no program takes it: as in a terminal, it leaves if the
        // input is empty, and else deletes a character.
        function endInput() {
            if (editor.value) {
                editor.deleteNext();
            } else if (mayRun()) {
                run(engine.exit, { remembers: false }).catch(console.error);
            }
        }

        function clear() {
            if (!clearButton.disabled) {
                output.clear(engine.clearNote, {
                    emptyElements: true,
                    examples: state === "ready" ? engine.examples : undefined,
                });
            }
        }

        // Puts text into the input, where the visitor can change it first. Up
        // brings back what was there, unless it was meant for a program.
        function suggest(text) {
            if (editor.value.trim() && !maySend()) {
                editor.remember(editor.value);
            }
            editor.setText(text);
            if (!isTouch()) {
                focusInput();
            }
        }

        // Ctrl+R looks for what is in the input. With an empty one, it is asked
        // for first; then Enter does the same as Ctrl+R, and doesn't run it.
        function search() {
            if (!editor.value) {
                searching = !searching;
            } else {
                const found = editor.search();
                searching = searching && !found && "failed";
            }
            showInput();
        }

        clearButton.addEventListener("click", clear);
        element("form").addEventListener("submit", (event) => {
            event.preventDefault();
            const now = performance.now();
            if (searching) {
                search();
            } else if (screenShown) {
                screen.close();
            } else if (!isWorking() || (maySend() && editor.value)) {
                enter({ explicit: true });
            } else if (isAsked()) {
                if (now > startedAt + SECOND_TAP_MS) {
                    send(); // an empty line
                }
            } else if (now > Math.max(startedAt, sentAt) + SECOND_TAP_MS) {
                interrupt();
            }
        });

        /* ------------------------------------------------------------------ */
        /* Keys                                                                */
        /* ------------------------------------------------------------------ */

        // Tab indents, so there has to be another way out for the keyboard:
        // Tab leaves an empty input, and any input right after Escape.
        let tabLeaves = false;

        // What a key does, from a keyboard or from the key row. True if it did
        // something, so that the browser must not.
        function press({ key, ctrlKey, shiftKey, altKey, metaKey }) {
            const ctrl = Boolean(ctrlKey) && !altKey && !metaKey;
            const plain = !ctrlKey && !altKey && !metaKey;
            const letter = ctrl && key.toLowerCase();
            const leave = tabLeaves;
            tabLeaves = key === "Escape";

            if (screenShown) {
                return pressOnScreen(key, ctrl);
            }
            if (letter === "c") {
                interrupt();
                return true;
            }
            if (letter === "l") {
                clear();
                return true;
            }
            if (searching && (key === "Enter" || key === "Escape")) {
                if (key === "Enter") {
                    search();
                } else {
                    interrupt();
                }
                return true;
            }
            if (key === "Enter") {
                // In the middle of several lines it adds one, too.
                const isInside =
                    !maySend() && editor.value.includes("\n", editor.caret);
                if (ctrlKey || metaKey) {
                    enter({ explicit: true });
                } else if (shiftKey || !enterSends() || isInside) {
                    editor.newline();
                    explainEnter();
                } else {
                    enter();
                }
                return true;
            }
            const isNamed = plain && key.length > 1;
            const { value: text } = editor;
            if ((ctrl || isNamed) && reader?.onKey?.(key, { ctrl, text })) {
                editor.erase();
                return true;
            }
            if (letter === "d") {
                endInput();
                return true;
            }
            if (letter === "r") {
                search();
                return true;
            }
            if (LINE_KEYS.includes(letter) && !shiftKey) {
                editor.lineKey(letter);
                return true;
            }
            if (key === "PageUp" || key === "PageDown") {
                output.scrollPage(key === "PageUp" ? -1 : 1);
                return true;
            }
            if (!plain) {
                return false;
            }
            if (key === "Tab") {
                if (leave || !editor.value) {
                    return false;
                }
                if (!shiftKey && engine.complete && mayRun() && followsText()) {
                    complete().catch(console.error);
                    return true;
                }
            }
            return editor.press({ key, shiftKey });
        }

        // On touch screens Enter doesn't run anything. Say so once.
        function explainEnter() {
            const name = "enterExplained";
            if (isTouch() && !enterRuns() && mayRun() && !settings.get(name, false)) {
                settings.set(name, true);
                output.note(
                    "Enter adds a line, and the run button runs it. To run with Enter, change that under more.",
                );
            }
        }

        // Is there only a caret, with some text before it on its line?
        function followsText() {
            const { selectionStart, selectionEnd, value } = inputEl;
            const line = value.slice(0, selectionStart).split("\n").at(-1);
            return selectionStart === selectionEnd && line.trim() !== "";
        }

        async function complete() {
            const { value, caret } = editor;
            const completion = await engine.complete(value, caret);
            if (editor.value !== value || editor.caret !== caret) {
                return;
            }
            if (!completion) {
                editor.press({ key: "Tab" });
            } else if (completion.insert) {
                editor.insert(completion.insert);
            } else if (completion.choices.length > 1) {
                const { choices } = completion;
                const more = choices.length - MAX_CHOICES;
                output.note(
                    choices.slice(0, MAX_CHOICES).join("  ") +
                        (more > 0 ? `  … ${more} more` : ""),
                );
            }
        }

        // Text for a full-screen program arrives through passToScreen(), so
        // that the browser and the on-screen keyboard can edit it.
        function pressOnScreen(key, ctrl = false) {
            const isText = key.length === 1 && !ctrl;
            if (isText || (key === "Backspace" && editor.value)) {
                return false;
            }
            const taken = screen.key(key, { ctrl });
            if (taken) {
                clearScreenText();
            }
            return taken;
        }

        function clearScreenText() {
            screenText = "";
            editor.erase();
        }

        // The program gets every change to the input at once. The keyboard may
        // also have replaced a word: go back to the first difference, and type
        // the rest again.
        function passToScreen() {
            const before = [...screenText];
            const after = [...editor.value];
            let same = 0;
            while (same < before.length && before[same] === after[same]) {
                same++;
            }
            if (same === before.length && same === after.length) {
                return;
            }
            screenText = editor.value;
            screen.edit(before.length - same, after.slice(same).join(""));
            if (screenText.includes("\n")) {
                clearScreenText();
            }
        }

        // Has the visitor just typed a character while ctrl was held? It can't
        // be seen earlier: on-screen keyboards don't say which key was pressed.
        function takeWithCtrl() {
            const { value, caret } = editor;
            if (!holdsCtrl || value.length !== lastLength + 1 || !caret) {
                return false;
            }
            holdCtrl(false);
            editor.replace(caret - 1, caret, "");
            press({ key: value[caret - 1], ctrlKey: true });
            return true;
        }

        function onInputChange() {
            if (takeWithCtrl()) {
                return;
            }
            lastLength = editor.value.length;
            if (screenShown) {
                passToScreen();
            } else if (!editor.value.trim()) {
                continuation = false;
                dropUnfinishedNote();
            }
            if (searching === "failed") {
                searching = true; // for something else
            }
            showInput();
        }

        document.addEventListener("keydown", (event) => {
            const { key, ctrlKey, metaKey, altKey } = event;
            // Safari sends the Enter that ends a composition (an IME choosing
            // characters) as keyCode 229, without isComposing.
            if (
                event.isComposing ||
                event.keyCode === 229 ||
                MODIFIER_KEYS.includes(key) ||
                panelEl.open
            ) {
                return;
            }

            const { activeElement } = document;
            const stops =
                ctrlKey &&
                key.toLowerCase() === "c" &&
                isWorking() &&
                !screenShown; // the program gets it, or the browser copies
            if (activeElement !== inputEl && !stops) {
                if (activeElement !== document.body && activeElement !== outputEl) {
                    return;
                }
                // Typing or pasting anywhere goes into the input: the browser
                // looks for the focus only after this. Space still scrolls.
                const command = ctrlKey || metaKey;
                if (screenShown && !isTouch() && !command && /^.$/u.test(key)) {
                    // The terminal misses a key that came before the focus.
                    focusInput();
                    screen.edit(0, key);
                    event.preventDefault();
                    return;
                }
                if (command ? key.toLowerCase() === "v" : /^\S$/u.test(key) && !altKey) {
                    focusInput();
                    return;
                }
                if (!command && !screenShown && !key.startsWith("Page")) {
                    return;
                }
            }

            const selection = document.getSelection();
            if (ctrlKey && key.toLowerCase() === "c") {
                if (inputEl.selectionStart !== inputEl.selectionEnd) {
                    return; // the browser copies
                }
                if (!selection.isCollapsed) {
                    // Once copied, so that the next Ctrl+C stops the command.
                    setTimeout(() => selection.removeAllRanges());
                    return;
                }
            }
            if (press(event)) {
                event.preventDefault();
            }
        });

        // Some on-screen keyboards don't say which key Enter is.
        inputEl.addEventListener("beforeinput", (event) => {
            if (event.inputType === "insertLineBreak" && !event.isComposing) {
                event.preventDefault();
                press({ key: "Enter" });
            }
        });
        inputEl.addEventListener("blur", () => {
            tabLeaves = false;
        });

        function holdCtrl(next) {
            holdsCtrl = next;
            element("keys")
                .querySelector("[aria-pressed]")
                ?.setAttribute("aria-pressed", String(next));
        }

        function addKeyButton(item) {
            const { label, key, ctrl, shift, name, id, holds } =
                typeof item === "string" ? { label: item } : item;
            const use = () => {
                if (holds) {
                    holdCtrl(!holdsCtrl);
                    return;
                }
                if (!key) {
                    editor.insert(item); // takeWithCtrl() sees it
                    return;
                }
                holdCtrl(false);
                const event = { key, ctrlKey: ctrl, shiftKey: shift };
                // Where the browser would act by itself, imitate it. This Tab
                // never leaves the input.
                if (!press(event) && !screenShown && !editor.press(event)) {
                    editor.moveCaret(key);
                }
            };

            const button = document.createElement("button");
            button.type = "button";
            button.className = "repl-key";
            button.textContent = label;
            if (name) {
                button.setAttribute("aria-label", name);
            }
            if (id) {
                button.id = id;
            }
            if (holds) {
                button.setAttribute("aria-pressed", "false");
            }

            // Arrows repeat while they are held down, as on a keyboard.
            let timer = 0;
            let repeated = false;
            const repeat = () => {
                repeated = true;
                use();
                timer = setTimeout(repeat, KEY_REPEAT_MS);
            };
            button.addEventListener("pointerdown", () => {
                repeated = false;
                if (key?.startsWith("Arrow")) {
                    timer = setTimeout(repeat, KEY_REPEAT_DELAY_MS);
                }
            });
            for (const end of ["pointerup", "pointercancel", "pointerleave"]) {
                button.addEventListener(end, () => clearTimeout(timer));
            }
            button.addEventListener("click", () => {
                if (!repeated) {
                    use();
                }
                repeated = false;
            });
            element("keys").append(button);
        }

        COMMON_KEYS.forEach(addKeyButton);
        // Only there while Enter runs the command.
        addKeyButton({
            label: "new line",
            key: "Enter",
            shift: true,
            id: "repl-newline",
        });
        engine.keys.forEach(addKeyButton);

        /* ------------------------------------------------------------------ */
        /* Panel                                                               */
        /* ------------------------------------------------------------------ */

        const wrapBox = element("wrap");
        const enterRunsBox = element("enter-runs");
        const keepHistoryBox = element("keep-history");

        const restart = {
            label: "Restart",
            get detail() {
                return engine.restartNote;
            },
            run: reload,
        };

        function reload() {
            global.onbeforeunload = null;
            global.location.reload();
        }

        function applySettings() {
            const size = settings.get("textSize", null);
            const wrap = settings.get("wrap", isTouch());
            output.keepPlace(() => {
                replEl.style.setProperty("--text-size", size && `${size}px`);
                outputEl.classList.toggle("repl-nowrap", !wrap);
            });
            element("text-size").textContent = `${textSize()} px`;
            wrapBox.checked = wrap;
            enterRunsBox.checked = enterRuns();
            keepHistoryBox.checked = keepsHistory();
            showState();
        }

        function textSize() {
            return Math.round(
                Number.parseFloat(global.getComputedStyle(outputEl).fontSize),
            );
        }

        function changeTextSize(step) {
            const size = textSize() + step;
            if (size >= MIN_TEXT_PX && size <= MAX_TEXT_PX) {
                settings.set("textSize", size);
                applySettings();
                announceResize();
            }
        }

        element("smaller").addEventListener("click", () => changeTextSize(-1));
        element("larger").addEventListener("click", () => changeTextSize(1));
        wrapBox.addEventListener("change", () => {
            settings.set("wrap", wrapBox.checked);
            applySettings();
        });
        enterRunsBox.addEventListener("change", () => {
            settings.set("enterRuns", enterRunsBox.checked);
            applySettings();
        });
        keepHistoryBox.addEventListener("change", () => {
            settings.set("keepHistory", keepHistoryBox.checked);
            if (!keepHistoryBox.checked) {
                settings.forget("history");
                settings.forget("draft");
                useCommands([]);
            }
        });

        async function act({ run, danger }) {
            panelEl.close();
            setActing(true);
            try {
                const question =
                    typeof danger === "function" ? await danger() : danger;
                if (!question || global.confirm(question)) {
                    await run();
                }
            } catch (error) {
                showError(error);
            }
            setActing(false);
            runTypedAhead();
        }

        function createActionButton(action) {
            const button = document.createElement("button");
            button.type = "button";
            button.className = "repl-panel-action";
            button.classList.toggle("repl-danger", Boolean(action.danger));
            button.textContent = action.label;
            if (action.detail) {
                const detail = document.createElement("small");
                detail.textContent = action.detail;
                button.append(detail);
            }
            button.disabled = acting;
            button.addEventListener("click", () => act(action));
            return button;
        }

        function openPanel() {
            const { actions } = engine;
            element("actions").replaceChildren(
                Repl.createCopyButton("repl-panel-action", "Copy all output", () =>
                    output.text(),
                ),
                ...[
                    {
                        label: "Save output as a file",
                        run: () =>
                            Repl.saveFile(`${engine.name}.txt`, output.text()),
                    },
                    ...actions.filter(({ danger }) => !danger),
                    restart,
                    ...actions.filter(({ danger }) => danger),
                ].map(createActionButton),
            );
            element("help-title").textContent = isTouch()
                ? "With a keyboard"
                : "Keys";
            element("help").replaceChildren(
                ...[...new Map([...keyHelp(), ...engine.help])].flatMap(([keys, effect]) => {
                    const term = document.createElement("dt");
                    term.append(createKbd(keys));
                    const description = document.createElement("dd");
                    description.textContent = effect;
                    return [term, description];
                }),
            );
            panelEl.showModal();
            // Not the first button, where a stray Enter would do something.
            panelEl.firstElementChild.focus();
        }

        function keyHelp() {
            return [
                enterRuns() ? ["Enter", "Run"] : ["Enter", "New line"],
                ["Shift+Enter", "New line"],
                ["Ctrl+Enter", "Run"],
                ["↑ ↓", "Earlier commands"],
                ["Ctrl+R", "Find an earlier command"],
                ["Tab", engine.complete ? "Complete, or indent" : "Indent"],
                ["Esc, then Tab", "Leave the input"],
                [
                    "Ctrl+C",
                    engine.interrupt
                        ? "Stop the command, or empty the input"
                        : "Empty the input",
                ],
                ["Ctrl+D", "End the input of a program, or leave it"],
                ["Ctrl+U Ctrl+K", "Delete up to the caret, or after it"],
                ["Ctrl+L", "Clear"],
                ["PgUp PgDn", "Scroll the output"],
            ];
        }

        // Files that are dropped on the console. Without this the browser would
        // open them, and leave the page.
        replEl.addEventListener("dragover", (event) => {
            if (event.dataTransfer.types.includes("Files")) {
                event.preventDefault();
                replEl.toggleAttribute("data-drop", Boolean(engine.addFiles));
            }
        });
        replEl.addEventListener("dragleave", ({ relatedTarget }) => {
            if (!replEl.contains(relatedTarget)) {
                replEl.removeAttribute("data-drop");
            }
        });
        replEl.addEventListener("drop", (event) => {
            const files = [...event.dataTransfer.files];
            replEl.removeAttribute("data-drop");
            if (files.length === 0) {
                return; // text, for the input
            }
            event.preventDefault();
            const mayAct = (state === "ready" || state === "running") && !acting;
            if (engine.addFiles && mayAct) {
                act({ run: () => engine.addFiles(files) }).then(returnToInput);
            }
        });

        element("more").addEventListener("click", openPanel);
        element("close").addEventListener("click", () => panelEl.close());
        // Only the backdrop: the panel itself is covered by its content.
        panelEl.addEventListener("click", (event) => {
            if (event.target === panelEl) {
                panelEl.close();
            }
        });

        /* ------------------------------------------------------------------ */
        /* What the engine gets                                                */
        /* ------------------------------------------------------------------ */

        const resizeListeners = [];
        function announceResize() {
            resizeListeners.forEach((listener) => listener());
        }

        const ui = {
            write: output.write,
            remainingOutput: output.remaining,
            markTruncated: output.markTruncated,
            note(text) {
                output.note(text);
            },
            addOutput: output.addElement,
            follow: output.changed,
            clear() {
                output.clear(engine.clearNote);
            },
            steps: output.addSteps,

            setPrompt(first, next = continuationPrompt) {
                prompt = first;
                continuationPrompt = next;
                showInput();
            },
            suggest,
            takeInput(next) {
                if (next) {
                    putTypedAheadAside();
                }
                reader = next;
                editor.useHistory(next ? (next.history ?? noHistory) : commands);
                showState();
            },
            get commandHistory() {
                return commands;
            },

            addScreen(added) {
                screen = added;
                screen.element.classList.add("repl-screen");
                element("view").append(screen.element);
            },
            showScreen() {
                putTypedAheadAside();
                screenShown = true;
                clearScreenText();
                showState();
                focusInput();
            },
            hideScreen() {
                if (!screenShown) {
                    return;
                }
                const hadFocus = screen.element.contains(document.activeElement);
                clearScreenText();
                screenShown = false;
                showState();
                if (hadFocus) {
                    focusInput();
                }
            },

            isTouch,
            reload,
            onResize(listener) {
                resizeListeners.push(listener);
            },
            died(message) {
                output.note(message, {
                    kind: "problem",
                    label: "restart",
                    onClick: restart.run,
                });
                setState("error");
                announce(message);
                endRun();
            },
        };

        /* ------------------------------------------------------------------ */
        /* Start                                                               */
        /* ------------------------------------------------------------------ */

        async function start() {
            settings.set(startedName, true);
            setState("loading");
            try {
                await engine.start(ui);
            } catch (error) {
                console.error(error);
                const advice =
                    error?.advice ?? "Check your connection and try again.";
                const message = `Couldn't start ${title}. ${advice}`;
                output.failSteps();
                output.note(message, {
                    kind: "problem",
                    label: "retry",
                    onClick: restart.run,
                });
                setState("error");
                announce(message);
                return;
            }
            if (state !== "loading") {
                return; // it died meanwhile
            }
            if (engine.history) {
                useCommands(engine.history());
            }
            output.welcome(engine.welcome(), engine.examples);
            setState("ready");
            announce(`${title} is ready`);
            runTypedAhead();
        }

        // Someone who pays for their data decides when it is used.
        function askToStart() {
            const line = output.note(
                `${title} runs in your browser. The first start downloads ${engine.downloadSize}.`,
                { label: "start", onClick: () => startNow() },
            );
            startNow = () => {
                line.remove();
                start();
            };
            setState("waiting");
        }

        // The page may be gone for good once it is hidden. What is typed for a
        // program is not kept.
        document.addEventListener("visibilitychange", () => {
            if (document.hidden && keepsHistory()) {
                settings.set(draftName, maySend() ? "" : editor.value);
            }
        });

        touch.addEventListener("change", applySettings);
        new ResizeObserver(() => {
            output.resized();
            announceResize();
        }).observe(outputEl);

        trackVisibleArea();
        setUpWidth(element("width"), replEl.parentElement, focusInput);
        keepHistoryBox.parentElement.hidden = Boolean(engine.history);
        applySettings();

        if (keepsHistory()) {
            useCommands(settings.get(historyName, []));
            editor.setText(settings.get(draftName, ""));
        }
        if (!isTouch()) {
            focusInput();
        }

        const { connection } = navigator;
        const onMeteredDevice = isTouch() || connection?.saveData;
        if (onMeteredDevice && !settings.get(startedName, false)) {
            askToStart();
        } else {
            start();
        }
    };
})(window);
