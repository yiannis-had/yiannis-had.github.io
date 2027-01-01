/*
 * The output of a REPL: a scrolling pane of blocks. A block is an echoed
 * command, a run of text of one kind, a table, a note, the log of the start,
 * or an element that an engine fills itself.
 *
 *   Repl.createOutput(element, { jumpButton, onReuse })
 *
 *     element           the pane
 *     jumpButton        shown when something arrived below what the visitor
 *                       is reading; takes them there
 *     onReuse(source)   the visitor wants an earlier command, or an example,
 *                       in the input
 *
 *   Repl.createCopyButton(className, label, getText)
 *
 * What it returns is described at each function. console.js passes some of it
 * on to engines, and documents that part of it for them.
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    // What one command can print. Of more than that the end is shown too, once
    // the command is over: that is where the result or the error is.
    const MAX_COMMAND_CHARS = 500_000;
    const MAX_END_CHARS = 20_000;
    // What is kept of its errors, to find the last line.
    const MAX_ERROR_CHARS = 10_000;
    // What the page keeps. The oldest blocks go first.
    const MAX_OUTPUT_CHARS = 1_000_000;

    // How near the end counts as being there.
    const END_DISTANCE_PX = 8;
    const FLASH_MS = 1500;

    // The console's own words, which are not copied or saved.
    const OWN_BLOCKS = ".repl-note, .repl-problem, .repl-log, .repl-examples";

    const STEP_MARKS = { pending: "·", active: "…", done: "✓", error: "✕" };

    function create(tag, className, text = "") {
        const node = document.createElement(tag);
        node.className = className;
        node.textContent = text;
        return node;
    }

    function createButton(className, label, onClick) {
        const button = create("button", className, label);
        button.type = "button";
        button.addEventListener("click", onClick);
        return button;
    }

    // A button that copies what getText() returns, and says so on itself.
    Repl.createCopyButton = function createCopyButton(className, label, getText) {
        const button = createButton(className, label, async () => {
            try {
                await Repl.copyText(getText());
                button.textContent = "copied";
            } catch (error) {
                console.error(error);
                button.textContent = "couldn't copy";
            }
            setTimeout(() => {
                button.textContent = label;
            }, FLASH_MS);
        });
        return button;
    };

    Repl.createOutput = function createOutput(element, { jumpButton, onReuse }) {
        // What a command has printed, or what came between two commands.
        const newRun = () => ({
            chars: 0,
            // The note that something is missing.
            truncated: null,
            // The last of what was too much: { text, kind }, and how many
            // characters that is, and was.
            end: [],
            endChars: 0,
            leftOut: 0,
            elements: [],
            errors: "",
        });
        let run = newRun();

        // Text goes to the last block while it is of the same kind.
        let block = null;
        let blockKind = null;
        // Blocks that go when the first command runs.
        let intro = [];
        let undoButton = null;

        function addBlock(kind) {
            flush();
            block = null;
            return element.appendChild(create("div", `repl-block repl-${kind}`));
        }

        /* ------------------------------------------------------------------ */
        /* Drawing and scrolling                                               */
        /* ------------------------------------------------------------------ */

        // Text is collected and drawn once a frame. A text node for every
        // write would slow long output to a crawl, in WebKit most of all, and
        // so would reading scrollHeight every time.
        let pending = [];
        let frame = 0;

        function changed() {
            frame ||= global.requestAnimationFrame(draw);
        }

        function draw() {
            frame = 0;
            flush();
            if (following) {
                toEnd();
            } else {
                jumpButton.hidden = false;
            }
        }

        function flush() {
            const texts = pending;
            pending = [];
            for (const { text, kind } of texts) {
                if (!block || kind !== blockKind || kind === "table") {
                    block = addBlock(kind);
                    blockKind = kind;
                }
                block.append(text);
            }
        }

        // The end stays in view until the visitor scrolls up.
        let following = true;
        let lastTop = 0;
        let lastHeight = 0;

        function toEnd() {
            following = true;
            jumpButton.hidden = true;
            element.scrollTop = element.scrollHeight;
        }

        element.addEventListener("scroll", () => {
            const { scrollTop, scrollHeight, clientHeight } = element;
            if (scrollHeight - scrollTop - clientHeight < END_DISTANCE_PX) {
                following = true;
                jumpButton.hidden = true;
            } else if (scrollTop < lastTop && clientHeight <= lastHeight) {
                // Only moving up leaves the end. Otherwise there is just more
                // text than when the page itself scrolled. And if the pane has
                // grown, because the input got smaller or the keyboard went
                // away, it was the browser that moved up.
                following = false;
            }
            lastTop = scrollTop;
            lastHeight = clientHeight;
        });
        jumpButton.addEventListener("click", toEnd);

        // Makes a change to the layout of all text without losing the
        // visitor's place in it.
        function keepPlace(change) {
            const { top } = element.getBoundingClientRect();
            const first = [...element.children].find(
                (child) => child.getBoundingClientRect().bottom > top,
            );
            const before = first?.getBoundingClientRect();
            change();
            if (following) {
                toEnd();
            } else if (first) {
                const after = first.getBoundingClientRect();
                const share = Math.max(0, top - before.top) / before.height || 0;
                element.scrollTop += after.top + share * after.height - top;
            }
        }

        /* ------------------------------------------------------------------ */
        /* Text                                                                */
        /* ------------------------------------------------------------------ */

        function write(text, kind = "stdout") {
            const shown = text.slice(0, MAX_COMMAND_CHARS - run.chars);
            run.chars += shown.length;
            if (kind === "stderr") {
                run.errors = (run.errors + text).slice(-MAX_ERROR_CHARS);
            }
            if (shown) {
                const last = pending.at(-1);
                if (last?.kind === kind && kind !== "table") {
                    last.text += shown;
                } else {
                    pending.push({ text: shown, kind });
                }
                changed();
            }
            if (shown.length < text.length) {
                run.truncated ??= note(
                    "This is too long to show. The end follows when the command is over.",
                );
                keepEnd(text.slice(shown.length), kind);
            }
        }

        function keepEnd(text, kind) {
            const last = run.end.at(-1);
            if (last?.kind === kind) {
                last.text += text;
            } else {
                run.end.push({ text, kind });
            }
            run.leftOut += text.length;
            run.endChars += text.length;
            // Not at every write, which would take long.
            if (run.endChars > 2 * MAX_END_CHARS) {
                cutEnd();
            }
        }

        function cutEnd() {
            while (run.endChars > MAX_END_CHARS) {
                const [first] = run.end;
                const cut = Math.min(first.text.length, run.endChars - MAX_END_CHARS);
                first.text = first.text.slice(cut);
                run.endChars -= cut;
                if (!first.text) {
                    run.end.shift();
                }
            }
        }

        function showEnd() {
            if (run.end.length === 0) {
                return;
            }
            cutEnd();
            const missing = run.leftOut - run.endChars;
            run.truncated.textContent = `${missing.toLocaleString("en")} characters are left out here.`;
            run.truncated.hidden = missing === 0;
            pending.push(...run.end);
            flush();
        }

        function markTruncated() {
            run.truncated ??= note("The rest is too long to show and was left out.");
        }

        // A dim line, or with kind "problem" one in the colour of errors, with
        // an optional button.
        function note(text, { kind = "note", label, onClick } = {}) {
            const line = addBlock(kind);
            line.append(text);
            if (label) {
                line.append(" ", createButton("repl-action", label, onClick));
            }
            changed();
            return line;
        }

        /* ------------------------------------------------------------------ */
        /* Start                                                               */
        /* ------------------------------------------------------------------ */

        let log = null;
        let steps = [];

        function setStep(step, state, text) {
            step.row.dataset.state = state;
            step.mark.textContent = STEP_MARKS[state];
            if (text) {
                step.label.textContent = text;
            }
            step.progress.textContent = "";
            changed();
        }

        function addSteps(texts) {
            failSteps();
            if (!log?.isConnected) {
                log = addBlock("log");
                intro.push(log);
            }
            steps = texts.map((text) => {
                const step = {
                    row: create("div", "repl-step"),
                    mark: create("span", "repl-step-mark"),
                    label: create("span", "", text),
                    progress: create("span", "repl-step-progress"),
                };
                step.mark.setAttribute("aria-hidden", "true");
                step.row.append(step.mark, step.label, step.progress);
                log.append(step.row);
                setStep(step, "pending");
                return step;
            });
            return steps.map((step) => ({
                start: () => setStep(step, "active"),
                progress: (text) => {
                    step.progress.textContent = text;
                },
                done: (text) => setStep(step, "done", text),
            }));
        }

        // Ends an unfinished list: the step that was running is where it
        // failed, and those after it never ran.
        function failSteps() {
            for (const step of steps) {
                if (step.row.dataset.state === "active") {
                    setStep(step, "error");
                } else if (step.row.dataset.state === "pending") {
                    step.row.remove();
                }
            }
            steps = [];
        }

        // The first lines: what this is, and things to try.
        function welcome(parts, examples) {
            const line = addBlock("note");
            for (const part of parts) {
                line.append(
                    typeof part === "string" ? part : create("code", "", part.code),
                );
            }
            intro.push(line);
            addExamples(examples);
        }

        function addExamples(examples) {
            const list = addBlock("examples");
            for (const text of examples) {
                list.append(
                    createButton("repl-action", text, () => onReuse(text)),
                );
            }
            intro.push(list);
            changed();
        }

        /* ------------------------------------------------------------------ */
        /* Commands                                                            */
        /* ------------------------------------------------------------------ */

        // A command that was dropped with Ctrl+C, as a terminal shows it.
        function addCancelled(source, prompt, continuationPrompt) {
            addEcho(source, prompt, continuationPrompt, "^C");
            following = true;
            changed();
        }

        function startCommand(source, prompt, continuationPrompt) {
            flush();
            intro.forEach((node) => node.remove());
            intro = [];
            undoButton?.remove();
            dropOldest();
            run = newRun();
            addEcho(source, prompt, continuationPrompt);
            // The visitor wants to see what they ran.
            following = true;
            element.scrollLeft = 0;
            changed();
        }

        // Later output starts a block of its own. Returns the last line of
        // the errors that the command printed, if any.
        function endCommand() {
            flush();
            showEnd();
            const { errors } = run;
            run = newRun();
            block = null;
            return errors.trimEnd().split("\n").at(-1);
        }

        function dropOldest() {
            const blocks = [...element.children];
            let chars = 0;
            const last = blocks.findLastIndex((child) => {
                chars += child.textContent.length;
                return chars > MAX_OUTPUT_CHARS;
            });
            if (last >= 0) {
                blocks.slice(0, last + 1).forEach((child) => child.remove());
                element.prepend(note("Older output was removed."));
            }
        }

        function addEcho(source, prompt, continuationPrompt, ending = "") {
            const echo = addBlock("echo");
            const code = create("span", "repl-source");
            // The blank line that ends a block isn't worth showing.
            const lines = source.trimEnd().split("\n");
            lines.forEach((text, index) => {
                const end = index < lines.length - 1 ? "\n" : ending;
                const line = create("span", "", text + end);
                // Drawn by the CSS, so that it is never copied.
                line.dataset.prompt = index === 0 ? prompt : continuationPrompt;
                code.append(line);
            });

            const tools = create("span", "repl-echo-tools");
            tools.append(
                Repl.createCopyButton("repl-tool", "copy", () => textAfter(echo)),
                createButton("repl-tool", "reuse", () =>
                    onReuse(source.trimEnd()),
                ),
            );
            // Not one tab stop more for every command. From the keyboard, Up
            // does what "reuse" does, and selecting text what "copy" does.
            for (const button of tools.children) {
                button.tabIndex = -1;
            }
            echo.append(code, ...(source.trim() ? [tools] : []));
        }

        /* ------------------------------------------------------------------ */
        /* Everything                                                          */
        /* ------------------------------------------------------------------ */

        // Commands and what they printed, without the console's own words.
        function textOf(blocks) {
            return blocks
                .filter((node) => !node.matches(OWN_BLOCKS))
                .map((node) => node.querySelector(".repl-source") ?? node)
                .map((node) => readText(node).replace(/\n$/, ""))
                .filter(Boolean)
                .join("\n");
        }

        // innerText leaves out what is hidden, so hide the notes meanwhile.
        function readText(node) {
            const notes = [...node.querySelectorAll(".repl-note")];
            notes.forEach((note) => (note.hidden = true));
            const text = node.innerText;
            notes.forEach((note) => (note.hidden = false));
            return text;
        }

        function textAfter(echo) {
            flush();
            const blocks = [...element.children];
            const after = blocks.slice(blocks.indexOf(echo) + 1);
            const next = after.findIndex((node) => node.matches(".repl-echo"));
            return textOf(next < 0 ? after : after.slice(0, next));
        }

        // The elements that an engine may still be filling stay in the page.
        // The visitor's own clear empties them; the engine's own does not,
        // since it knows what is in them. examples: what to offer again.
        function clear(text, { emptyElements = false, examples } = {}) {
            flush();
            intro = [];
            const live = run.elements.filter((node) => node.isConnected);
            const removed = [...element.children].flatMap((node) => {
                if (!live.includes(node)) {
                    return node;
                }
                if (!emptyElements) {
                    return [];
                }
                const past = node.cloneNode(false);
                past.append(...node.childNodes);
                return past;
            });
            // What is gone makes room for more.
            Object.assign(run, { ...newRun(), elements: run.elements });
            following = true;
            element.replaceChildren();
            const cleared = note(text, {
                label: "undo",
                onClick: () => {
                    cleared.replaceWith(...removed);
                    intro.forEach((node) => node.remove());
                    intro = [];
                    changed();
                },
            });
            undoButton = cleared.lastChild;
            if (examples) {
                addExamples(examples);
            }
            element.append(...live);
        }

        return {
            write,
            note,
            markTruncated,
            remaining: () => Math.max(0, MAX_COMMAND_CHARS - run.chars),
            addElement() {
                const node = addBlock("stdout");
                run.elements.push(node);
                return node;
            },
            changed,

            addSteps,
            failSteps,
            welcome,
            addCancelled,
            startCommand,
            endCommand,
            clear,
            text() {
                flush();
                return textOf([...element.children]);
            },

            // After the pane has changed size.
            resized() {
                lastHeight = element.clientHeight;
                if (following) {
                    toEnd();
                }
            },
            keepPlace,
            scrollPage(direction) {
                element.scrollBy(0, direction * element.clientHeight * 0.9);
            },
        };
    };
})(window);
