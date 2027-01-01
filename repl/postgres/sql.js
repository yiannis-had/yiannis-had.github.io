/*
 * SQL text for the Postgres REPL: reading what was typed, and laying out what
 * the server answers. Nothing here knows about the server or the page.
 *
 *   Repl.sql.splitScript(source)
 *       What psql would run one after the other:
 *         { sql, rows? }  a statement. rows: the lines after a "copy ... from
 *                         stdin;", up to a line with "\."
 *         { command }     a line that starts with a backslash
 *   Repl.sql.isUnfinished(source)
 *       Does source need another line?
 *   Repl.sql.changesEveryRow(source)
 *       Does it end with an update or a delete that has neither a where nor a
 *       semicolon? The where may be still to come.
 *   Repl.sql.quote(text)
 *       text as an SQL string.
 *   Repl.sql.formatTable(result, maxChars)
 *   Repl.sql.formatRecords(result, maxChars)
 *       Lay out { fields, rows, rowCount } as a table, or with a line for every
 *       column (psql's \x). Return the text and in `shown` how many rows fit;
 *       rowCount can be more than there are rows.
 *   Repl.sql.formatMessage(message, sql)
 *       An error or a notice, and for an error the place in sql.
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    /* --------------------------------------------------------------------- */
    /* Reading                                                               */
    /* --------------------------------------------------------------------- */

    // A semicolon is optional: Enter runs a statement as soon as it looks
    // finished. It doesn't while something is open, or after one of these.
    // `update` is not here, since it also ends `select ... for update`.
    const UNFINISHED_AFTER = new Set([
        "select", "from", "where", "group", "order", "by", "having", "limit",
        "offset", "and", "or", "not", "join", "inner", "left", "right",
        "full", "cross", "on", "using", "as", "is", "in", "like", "ilike",
        "between", "case", "when", "then", "else", "union", "intersect",
        "except", "into", "values", "set", "returning", "with", "insert",
        "delete", "merge", "create", "alter", "drop", "truncate", "explain",
        "distinct", "table", "do", "call", "copy", "grant", "revoke",
        "comment", "lock", "listen", "unlisten", "notify", "savepoint",
        "release", "prepare", "show", "reset", "discard", "references",
        "constraint", "primary", "foreign", "for", "fetch", "conflict",
        "nulls", "matched",
        ",", ".", "+", "-", "*", "/", "%", "=", "<", ">", "|", "&", "^", "~",
        "!", "@", "#", "?", ":",
    ]);

    // Endings that look unfinished by that rule, but end a statement:
    // `insert ... default values`, `vacuum full`, `set ... = on`, and so on.
    const FINISHED_AFTER = [
        ["default", "values"],
        ["vacuum", "full"],
        ["identity", "full"],
        ["match", "full"],
        ["=", "on"],
        ["to", "on"],
        ["nulls", "not", "distinct"],
        ["returning", "*"],
        ["unlisten", "*"],
    ];

    const SPACE = /\s+|--.*/y;
    // A name or a number. A $ inside a name, as in a$b, doesn't start a quote.
    const WORD = /[A-Za-z_\u0080-\uffff][\w$\u0080-\uffff]*|\d[\w.$]*/y;
    const DOLLAR_QUOTE = /\$(?:[A-Za-z_\u0080-\uffff][\w\u0080-\uffff]*)?\$/y;
    const END_OF_ROWS = /^\\\.\r?(?:\n|$)/gm;

    // Where a quoted text or a comment that starts at `start` is over, or -1.
    function endOfQuote(source, start, hasEscapes) {
        const quote = source[start];
        for (let i = start + 1; i < source.length; i++) {
            if (source[i] === "\\" && hasEscapes) {
                i++;
            } else if (source[i] === quote) {
                if (source[i + 1] !== quote) {
                    return i + 1;
                }
                i++; // a doubled quote stands for itself
            }
        }
        return -1;
    }

    function endOfComment(source, start) {
        let depth = 0; // unlike in other languages, they nest
        for (let i = start; i < source.length; i++) {
            if (source.startsWith("/*", i)) {
                depth++;
                i++;
            } else if (source.startsWith("*/", i)) {
                depth--;
                i++;
                if (depth === 0) {
                    return i + 1;
                }
            }
        }
        return -1;
    }

    /**
     * Reads one statement, up to its semicolon or the end of source. Returns
     *   end       where the next one starts
     *   tokens    its words, in lower case, and other characters. Of a quoted
     *             text only the quote
     *   isOpen    a quote, comment, bracket or function body isn't closed
     *   command   instead, if this is a line that starts with a backslash
     */
    function readStatement(source, start) {
        const tokens = [];
        let brackets = 0;
        // The body of `create function ... begin atomic ...; end` has
        // semicolons of its own.
        let bodies = 0;
        let position = start;

        const take = (pattern) => {
            pattern.lastIndex = position;
            const text = pattern.exec(source)?.[0] ?? "";
            position += text.length;
            return text;
        };

        while (position < source.length) {
            if (take(SPACE)) {
                continue;
            }

            const word = take(WORD).toLowerCase();
            if (word) {
                if (word === "atomic" && tokens.at(-1) === "begin") {
                    bodies++;
                } else if (bodies > 0 && word === "case") {
                    bodies++;
                } else if (bodies > 0 && word === "end") {
                    bodies--;
                }
                tokens.push(word);
                continue;
            }

            const char = source[position];
            const isComment = source.startsWith("/*", position);
            let end = position + 1;
            const dollarQuote = take(DOLLAR_QUOTE);
            if (dollarQuote) {
                end = source.indexOf(dollarQuote, position);
                end = end < 0 ? end : end + dollarQuote.length;
            } else if (isComment) {
                end = endOfComment(source, position);
            } else if (char === "'" || char === '"') {
                // Only E'...' has escapes with a backslash.
                const hasEscapes =
                    char === "'" &&
                    tokens.at(-1) === "e" &&
                    /[eE]/.test(source[position - 1]);
                end = endOfQuote(source, position, hasEscapes);
            } else if (char === "\\" && tokens.length === 0) {
                end = source.indexOf("\n", position);
                end = end < 0 ? source.length : end;
                return { end, tokens, command: source.slice(position, end) };
            } else if (char === "(" || char === "[") {
                brackets++;
            } else if (char === ")" || char === "]") {
                brackets = Math.max(0, brackets - 1);
            }

            if (!isComment) {
                tokens.push(char);
            }
            if (end < 0) {
                return { end: source.length, tokens, isOpen: true };
            }
            position = end;
            if (char === ";" && brackets === 0 && bodies === 0) {
                return { end, tokens, isOpen: false };
            }
        }
        return { end: position, tokens, isOpen: brackets > 0 || bodies > 0 };
    }

    function endsUnfinished(tokens) {
        const isFinished = FINISHED_AFTER.some((ending) =>
            ending.every((token, i) => token === tokens.at(i - ending.length)),
        );
        return !isFinished && UNFINISHED_AFTER.has(tokens.at(-1));
    }

    // Also says of each part whether it is unfinished.
    function splitScript(source) {
        const parts = [];
        let position = 0;
        while (position < source.length) {
            const { end, tokens, isOpen, command } = readStatement(source, position);
            const sql = source.slice(position, end).trim();
            position = end;
            if (command) {
                parts.push({ command, isUnfinished: false });
                continue;
            }
            if (tokens.length === 0 && !isOpen) {
                continue; // only spaces and comments
            }

            const part = {
                sql,
                isUnfinished: isOpen || endsUnfinished(tokens),
                changesEveryRow:
                    ["update", "delete"].includes(tokens[0]) &&
                    !tokens.includes("where") &&
                    tokens.at(-1) !== ";",
            };
            parts.push(part);
            const takesRows =
                tokens[0] === "copy" &&
                tokens.at(-1) === ";" &&
                tokens.some((token, i) => token === "from" && tokens[i + 1] === "stdin");
            const lineEnd = source.indexOf("\n", end);
            if (takesRows && lineEnd < 0) {
                part.isUnfinished = true;
            } else if (takesRows) {
                END_OF_ROWS.lastIndex = lineEnd;
                const last = END_OF_ROWS.exec(source);
                part.rows = source.slice(lineEnd + 1, last?.index);
                part.isUnfinished = !last;
                position = last ? END_OF_ROWS.lastIndex : source.length;
            }
        }
        return parts;
    }

    const isUnfinished = (source) =>
        splitScript(source).at(-1)?.isUnfinished ?? false;

    const changesEveryRow = (source) =>
        splitScript(source).at(-1)?.changesEveryRow ?? false;

    // With E'' a backslash means the same whatever the server's settings.
    const quote = (text) =>
        `E'${text.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`;

    /* --------------------------------------------------------------------- */
    /* Laying out                                                            */
    /* --------------------------------------------------------------------- */

    const MAX_CELL_CHARS = 500;
    // The types that psql aligns to the right: int8, int2, int4, oid, xid,
    // cid, float4, float8, money, numeric and xid8.
    const NUMBER_TYPES = new Set([
        20, 21, 23, 26, 28, 29, 700, 701, 790, 1700, 5069,
    ]);

    // In code points, which is what a character in the font mostly is.
    const widthOf = (text) => [...text].length;
    const spaces = (text, width) => " ".repeat(width - widthOf(text));

    // Values come as the text that Postgres makes of them, or as null.
    function formatCell(value) {
        const text = (value ?? "")
            .replace(/\r?\n/g, "\\n")
            .replaceAll("\r", "\\r")
            .replaceAll("\t", "\\t");
        return widthOf(text) > MAX_CELL_CHARS
            ? `${[...text].slice(0, MAX_CELL_CHARS).join("")}…`
            : text;
    }

    const formatRowCount = (count) => `(${count} ${count === 1 ? "row" : "rows"})\n`;

    function formatTable({ fields, rows, rowCount }, maxChars) {
        const names = fields.map(({ name }) => name);
        let widths = names.map(widthOf);
        const lines = [];
        for (const row of rows) {
            const cells = row.map(formatCell);
            const wider = cells.map((cell, i) => Math.max(widths[i], widthOf(cell)));
            const lineWidth = wider.reduce((sum, width) => sum + width + 3, 0);
            // One row always fits, and there are three lines around them.
            if (lines.length > 0 && (lines.length + 4) * lineWidth > maxChars) {
                break;
            }
            widths = wider;
            lines.push(cells);
        }

        const formatLine = (cells) =>
            cells
                .map((cell, i) => {
                    const fill = spaces(cell, widths[i]);
                    return NUMBER_TYPES.has(fields[i].dataTypeID)
                        ? ` ${fill}${cell} `
                        : ` ${cell}${fill} `;
                })
                .join("|")
                .trimEnd();
        const text = [
            formatLine(names),
            widths.map((width) => "-".repeat(width + 2)).join("+"),
            ...lines.map(formatLine),
            formatRowCount(rowCount),
        ].join("\n");
        return { text, shown: lines.length };
    }

    // Values are shown whole here, with their line breaks.
    function formatRecords({ fields, rows, rowCount }, maxChars) {
        const names = fields.map(({ name }) => name);
        const width = Math.max(0, ...names.map(widthOf));
        const nextLine = `\n${" ".repeat(width)} | `;
        let text = "";
        let shown = 0;
        for (const row of rows) {
            const lines = row.map((value, i) => {
                const label = names[i] + spaces(names[i], width);
                return `${label} | ${(value ?? "").replaceAll("\n", nextLine)}\n`;
            });
            const record = `-[ RECORD ${shown + 1} ]\n${lines.join("")}`;
            if (shown > 0 && text.length + record.length > maxChars) {
                break;
            }
            text += record;
            shown++;
        }
        return { text: text + formatRowCount(rowCount), shown };
    }

    // The line of sql that has the character at `position`, counted from 1,
    // and a mark below it. Long lines are cut to fit a phone.
    function showPosition(sql, position) {
        const before = [...sql].slice(0, position - 1).join("").split("\n");
        const line = sql.split("\n")[before.length - 1];
        const column = before.at(-1).length;
        const start = Math.max(0, column - 16);
        const end = column + 16;
        const label = `LINE ${before.length}: ${start > 0 ? "…" : ""}`;
        return [
            label + line.slice(start, end) + (end < line.length ? "…" : ""),
            `${" ".repeat(label.length + column - start)}^`,
        ];
    }

    function formatMessage({ severity, message, detail, hint, where, position }, sql) {
        const lines = [
            `${severity}:  ${message}`,
            ...(position ? showPosition(sql, Number(position)) : []),
            detail && `DETAIL:  ${detail}`,
            hint && `HINT:  ${hint}`,
            // For a notice this would only say that a function raised it.
            severity === "ERROR" && where && `CONTEXT:  ${where}`,
        ];
        return `${lines.filter(Boolean).join("\n")}\n`;
    }

    Repl.sql = {
        splitScript,
        isUnfinished,
        changesEveryRow,
        quote,
        formatTable,
        formatRecords,
        formatMessage,
    };
})(window);
