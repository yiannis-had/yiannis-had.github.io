/*
 * The input of a REPL as a small code editor: indentation, history, and
 * edits that the browser's undo understands. It knows nothing about running
 * commands, and draws nothing but the textarea.
 *
 *   Repl.createEditor(input, { indentAfter, onChange })
 *
 *     input         the textarea
 *     indentAfter   regex; a new line after a match is indented one level more
 *     onChange()    called after every change, by the visitor or by the page
 *
 * It returns:
 *
 *   value                       the text (read only)
 *   caret                       where the selection starts (read only)
 *   setText(text)               replace everything
 *   insert(text)                type text over the selection
 *   replace(start, end, text)   replace a part, leaving the caret after it
 *   newline(at)                 add an indented line, at the caret by default
 *   moveToEnd()
 *   deleteNext()                the character after the caret
 *   lineKey(letter)             what Ctrl+E, Ctrl+U and Ctrl+K do in a shell: go
 *                               to the end of the line, delete up to the caret,
 *                               or delete what follows it
 *   erase()                     empty the input so that undo can't bring the
 *                               text back, for what a program was given
 *   press({ key, shiftKey })    what an editing key does here; true if it did
 *                               something, so that the browser must not
 *   moveCaret(key)              what an arrow key does by itself, which a
 *                               button has to imitate
 *   remember(text)              add to the history
 *   useHistory(history)         what Up and Down go through, from now on
 *   search()                    recall the next older entry that contains
 *                               what was typed; false if there is none
 *
 *   Repl.createHistory(lines)   { lines, add(text) }, the newest line last
 *   Repl.addToHistory(lines, text)
 *                               a new list with one more, without the oldest
 *                               if it is long
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    const INDENT = "    ";
    const HISTORY_LIMIT = 100;

    // One level at the start of a line: a tab, also after a few spaces, or up
    // to four spaces.
    function indentWidth(line) {
        return /^(?: {0,3}\t| {0,4})/.exec(line)[0].length;
    }

    Repl.addToHistory = function addToHistory(lines, text) {
        const others = lines.at(-1) === text ? lines.slice(0, -1) : lines;
        return [...others, text].slice(-HISTORY_LIMIT);
    };

    Repl.createHistory = function createHistory(lines = []) {
        return {
            lines,
            add(text) {
                this.lines = Repl.addToHistory(this.lines, text);
            },
        };
    };

    Repl.createEditor = function createEditor(input, { indentAfter, onChange }) {
        let history = Repl.createHistory();
        // Where Up and Down are in the history. Past its end is the draft.
        let position = 0;
        let draft = "";

        function lineStart(at) {
            return input.value.slice(0, at).lastIndexOf("\n") + 1;
        }

        function changed() {
            // The CSS sets the limit, and scrolls beyond it. What is around
            // the input keeps its height meanwhile: if the output grew even
            // for a moment, the browser would scroll it.
            const { parentElement: form } = input;
            form.style.height = `${form.offsetHeight}px`;
            input.style.height = "auto";
            input.style.height = `${input.scrollHeight}px`;
            form.style.height = "";
            // A recalled command that was changed is a new draft.
            if (input.value !== history.lines[position]) {
                position = history.lines.length;
            }
            onChange();
        }

        /* ------------------------------------------------------------------ */
        /* Editing                                                             */
        /* ------------------------------------------------------------------ */

        // execCommand() is deprecated, but nothing else changes a textarea
        // and leaves its undo history intact. It works on whatever has the
        // focus, which the input may not have when a button is used.
        function replace(start, end, text) {
            input.setSelectionRange(start, end);
            if (start === end && !text) {
                return;
            }
            const edited =
                document.activeElement === input &&
                (text
                    ? document.execCommand("insertText", false, text)
                    : document.execCommand("delete"));
            // The browser reports its own edits with an "input" event.
            if (!edited) {
                input.setRangeText(text, start, end, "end");
                changed();
            }
        }

        function setText(text) {
            replace(0, input.value.length, text);
        }

        function newline(at = input.selectionStart) {
            const { value, selectionStart, selectionEnd } = input;
            const end = at === selectionStart ? selectionEnd : at;
            const line = value.slice(lineStart(at), at);
            const indent = /^[ \t]*/.exec(line)[0];
            replace(
                at,
                end,
                `\n${indent}${indentAfter.test(line) ? INDENT : ""}`,
            );
        }

        // Every line that the selection touches, in full. A line that it only
        // reaches the start of doesn't count.
        function selectedLines() {
            const { value, selectionStart: start, selectionEnd: end } = input;
            const from = lineStart(start);
            const last = end > start && value[end - 1] === "\n" ? end - 1 : end;
            const lineEnd = value.indexOf("\n", last);
            const to = lineEnd < 0 ? value.length : lineEnd;
            return { from, to, lines: value.slice(from, to).split("\n") };
        }

        // Tab indents every selected line, or adds an indent at the caret.
        function indent() {
            const { selectionStart: start, selectionEnd: end } = input;
            if (start === end) {
                replace(start, end, INDENT);
                return;
            }
            const { from, to, lines } = selectedLines();
            replace(from, to, lines.map((line) => INDENT + line).join("\n"));
            input.setSelectionRange(
                start + INDENT.length,
                end + INDENT.length * lines.length,
            );
        }

        // Shift+Tab takes a level off every selected line. At a caret after
        // some text it takes the space before it, as the inverse of Tab.
        function dedent() {
            const { value, selectionStart: start, selectionEnd: end } = input;
            const { from, to, lines } = selectedLines();
            const before = value.slice(from, start);
            const space = /(?:\t| {1,4})$/.exec(before);
            if (start === end && before.trim() && space) {
                replace(space.index + from, start, "");
                return;
            }
            const widths = lines.map(indentWidth);
            const removed = widths.reduce((sum, width) => sum + width, 0);
            if (removed === 0) {
                return;
            }
            replace(
                from,
                to,
                lines.map((line, index) => line.slice(widths[index])).join("\n"),
            );
            const newStart = Math.max(from, start - widths[0]);
            input.setSelectionRange(newStart, Math.max(newStart, end - removed));
        }

        // Backspace and Delete take a whole level of spaces at once, but only
        // from the end of a run of spaces that the caret is not inside of.
        function deleteIndent(key) {
            const { value, selectionStart: caret, selectionEnd } = input;
            const from = key === "Backspace" ? caret - INDENT.length : caret;
            const beside = value[key === "Backspace" ? caret : caret - 1];
            if (
                caret !== selectionEnd ||
                value.slice(from, from + INDENT.length) !== INDENT ||
                beside === " " ||
                beside === "\t"
            ) {
                return false;
            }
            replace(from, from + INDENT.length, "");
            return true;
        }

        function moveCaret(key) {
            const { value, selectionStart: caret } = input;
            const start = lineStart(caret);
            const column = caret - start;
            let next = caret;
            if (key === "ArrowLeft") {
                next = Math.max(0, caret - 1);
            } else if (key === "ArrowRight") {
                next = caret + 1;
            } else if (key === "ArrowUp" && start > 0) {
                const above = value.slice(0, start - 1);
                const aboveStart = lineStart(start - 1);
                next = Math.min(aboveStart + column, above.length);
            } else if (key === "ArrowDown" && value.includes("\n", caret)) {
                const belowStart = value.indexOf("\n", caret) + 1;
                const below = value.slice(belowStart).split("\n")[0];
                next = belowStart + Math.min(column, below.length);
            }
            input.setSelectionRange(next, next);
        }

        /* ------------------------------------------------------------------ */
        /* History                                                             */
        /* ------------------------------------------------------------------ */

        function recall(next) {
            const { lines } = history;
            if (position === lines.length) {
                draft = input.value;
            }
            position = next;
            setText(lines[position] ?? draft);
        }

        // Up recalls history from anywhere on the first line and Down from
        // anywhere on the last one. On other lines they move the caret.
        function browseHistory(key) {
            const { value, selectionStart, selectionEnd } = input;
            const between =
                key === "ArrowUp"
                    ? value.slice(0, selectionStart)
                    : value.slice(selectionEnd);
            if (selectionStart !== selectionEnd || between.includes("\n")) {
                return false;
            }
            const next = position + (key === "ArrowUp" ? -1 : 1);
            if (next >= 0 && next <= history.lines.length) {
                recall(next);
            }
            return true;
        }

        input.addEventListener("input", changed);

        return {
            get value() {
                return input.value;
            },
            get caret() {
                return input.selectionStart;
            },
            setText,
            insert(text) {
                replace(input.selectionStart, input.selectionEnd, text);
            },
            replace,
            newline,
            moveToEnd() {
                input.setSelectionRange(input.value.length, input.value.length);
            },
            deleteNext() {
                const { value, selectionStart: caret } = input;
                const [next = ""] = value.slice(caret);
                replace(caret, caret + next.length, "");
            },
            lineKey(letter) {
                const { value, selectionStart: caret } = input;
                const next = value.indexOf("\n", caret);
                const end = next < 0 ? value.length : next;
                if (letter === "e") {
                    input.setSelectionRange(end, end);
                } else if (letter === "u") {
                    replace(lineStart(caret), caret, "");
                } else {
                    replace(caret, end, "");
                }
            },
            erase() {
                input.value = "";
                changed();
            },

            press({ key, shiftKey = false }) {
                switch (key) {
                    case "Tab":
                        if (shiftKey) {
                            dedent();
                        } else {
                            indent();
                        }
                        return true;
                    case "Backspace":
                    case "Delete":
                        return deleteIndent(key);
                    case "ArrowUp":
                    case "ArrowDown":
                        return !shiftKey && browseHistory(key);
                    case "Escape": {
                        // Back from the history to what was typed.
                        const end = history.lines.length;
                        if (position === end) {
                            return false;
                        }
                        recall(end);
                        return true;
                    }
                    default:
                        return false;
                }
            },
            moveCaret,

            remember(text) {
                history.add(text);
                position = history.lines.length;
                draft = "";
            },
            useHistory(next) {
                if (next !== history) {
                    history = next;
                    position = history.lines.length;
                    draft = "";
                }
            },
            search() {
                const { lines } = history;
                const typed = position === lines.length ? input.value : draft;
                const found = lines.findLastIndex(
                    (text, index) => index < position && text.includes(typed),
                );
                if (found >= 0) {
                    recall(found);
                }
                return found >= 0;
            },
        };
    };
})(window);
