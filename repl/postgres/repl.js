/*
 * Postgres REPL engine (PostgreSQL in WebAssembly, loaded through PGlite).
 *
 * The shared console is loaded first and exposes createReplConsole(); this
 * file describes the Postgres runtime and starts the console.
 */
(function (global) {
    "use strict";

    /* --------------------------------------------------------------------- */
    /* SQL input                                                             */
    /* --------------------------------------------------------------------- */

    /*
     * A semicolon is optional. Enter runs the buffer as soon as it looks
     * finished; it asks for another line only when something is still open or
     * the last token clearly expects more input.
     *
     * `update` is intentionally absent: it also ends a complete
     * `select ... for update`.
     */
    const CONTINUATION_KEYWORDS = new Set([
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
    ]);

    const CONTINUATION_CHARS = new Set([
        ",", ".", "+", "-", "*", "/", "%", "=", "<", ">", "|", "&", "^", "~",
        "!", "@", "#", "?", ":",
    ]);

    // Endings that look unfinished by the rules above but end a statement:
    // `insert ... default values`, `vacuum full`, `set ... = on`,
    // `... returning *`, and so on.
    const COMPLETE_ENDINGS = [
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

    /**
     * Scans SQL without executing it.
     *
     * Returns whether every quote/comment/paren/bracket is closed, the last
     * significant character, and the last word (used to spot trailing
     * keywords). Quoted values are treated as complete operands, so
     * `select 'hi'` is finished.
     */
    function scanSQL(source) {
        let state = "normal";
        let blockDepth = 0;
        let dollarTag = null;
        let escapeString = false;
        let parens = 0;
        let brackets = 0;
        let lastChar = "";
        let token = "";
        let inWord = false;
        // The last few words (in lower case) and other characters, in order.
        let recent = [];

        const endWord = () => {
            inWord = false;
        };
        const add = (piece) => {
            recent = [...recent.slice(-2), piece];
        };

        for (let i = 0; i < source.length; i += 1) {
            const char = source[i];
            const next = source[i + 1];

            if (state === "line") {
                if (char === "\n") {
                    state = "normal";
                }
                continue;
            }

            if (state === "block") {
                if (char === "/" && next === "*") {
                    blockDepth += 1;
                    i += 1;
                } else if (char === "*" && next === "/") {
                    blockDepth -= 1;
                    i += 1;
                    if (blockDepth === 0) {
                        state = "normal";
                    }
                }
                continue;
            }

            if (state === "single") {
                if (escapeString && char === "\\") {
                    i += 1;
                } else if (char === "'") {
                    if (next === "'") {
                        i += 1;
                    } else {
                        state = "normal";
                    }
                }
                continue;
            }

            if (state === "double") {
                if (char === '"' && next === '"') {
                    i += 1;
                } else if (char === '"') {
                    state = "normal";
                }
                continue;
            }

            if (state === "dollar") {
                if (source.startsWith(dollarTag, i)) {
                    i += dollarTag.length - 1;
                    state = "normal";
                    token = "";
                    inWord = false;
                }
                continue;
            }

            if (char === "-" && next === "-") {
                state = "line";
                i += 1;
                endWord();
                continue;
            }

            if (char === "/" && next === "*") {
                state = "block";
                blockDepth = 1;
                i += 1;
                endWord();
                continue;
            }

            if (char === "'") {
                // E'...' strings honour backslash escapes; standard strings
                // do not.
                escapeString =
                    /[eE]/.test(source[i - 1] || "") &&
                    !/[A-Za-z0-9_$]/.test(source[i - 2] || "");
                state = "single";
                lastChar = char;
                token = "";
                inWord = false;
                add(char);
                continue;
            }

            if (char === '"') {
                state = "double";
                lastChar = char;
                token = "";
                inWord = false;
                add(char);
                continue;
            }

            // A $ inside a name, as in a$b, does not start a dollar quote.
            if (char === "$" && !/[\w$\u0080-￿]/.test(source[i - 1] || "")) {
                const match = /^\$([A-Za-z_][A-Za-z0-9_]*)?\$/.exec(
                    source.slice(i),
                );
                if (match) {
                    dollarTag = match[0];
                    state = "dollar";
                    i += dollarTag.length - 1;
                    lastChar = char;
                    token = "";
                    inWord = false;
                    add(char);
                    continue;
                }
            }

            if (char === "(") {
                parens += 1;
            } else if (char === ")") {
                parens = Math.max(0, parens - 1);
            } else if (char === "[") {
                brackets += 1;
            } else if (char === "]") {
                brackets = Math.max(0, brackets - 1);
            }

            if (/\s/.test(char)) {
                inWord = false;
                continue;
            }

            lastChar = char;

            if (/[A-Za-z_]/.test(char)) {
                if (inWord) {
                    token += char;
                    recent[recent.length - 1] = token.toLowerCase();
                } else {
                    token = char;
                    add(char.toLowerCase());
                }
                inWord = true;
            } else {
                token = "";
                inWord = false;
                add(char);
            }
        }

        // A line comment is closed by the end of the buffer; block comments
        // and quoted strings are not.
        if (state === "line") {
            state = "normal";
        }

        return {
            balanced: state === "normal" && parens === 0 && brackets === 0,
            lastChar,
            lastToken: token.toLowerCase(),
            recent,
        };
    }

    function needsMoreInput(source) {
        const { balanced, lastChar, lastToken, recent } = scanSQL(source);

        if (!balanced) {
            return true;
        }
        if (!lastChar || lastChar === ";") {
            return false;
        }
        const endsWith = (ending) =>
            ending.every(
                (piece, i) => recent[recent.length - ending.length + i] === piece,
            );
        if (COMPLETE_ENDINGS.some(endsWith)) {
            return false;
        }
        if (CONTINUATION_CHARS.has(lastChar)) {
            return true;
        }
        return CONTINUATION_KEYWORDS.has(lastToken);
    }

    /* --------------------------------------------------------------------- */
    /* SQL results                                                           */
    /* --------------------------------------------------------------------- */

    const NUMERIC_RE = /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;
    // int8, int2, int4, oid, float4 and float8: right-aligned even when a
    // value is not written as a plain number (NaN, Infinity).
    const NUMBER_TYPES = new Set([20, 21, 23, 26, 700, 701]);

    /** Width used for alignment; counted in code points, not UTF-16 units. */
    function displayWidth(text) {
        return [...text].length;
    }

    /** True for Date objects from any realm (page, worker, iframe). */
    function isDate(value) {
        return Object.prototype.toString.call(value) === "[object Date]";
    }

    function formatCell(value, maxCellChars) {
        let text;

        if (value === null || value === undefined) {
            return "";
        }

        if (typeof value === "boolean") {
            return value ? "t" : "f";
        }

        if (typeof value === "bigint") {
            text = value.toString();
        } else if (typeof value === "number") {
            text = String(value);
        } else if (isDate(value)) {
            text = value
                .toISOString()
                .replace("T", " ")
                .replace(/\.000Z$/, "+00")
                .replace(/Z$/, "+00");
        } else if (value instanceof Uint8Array) {
            text = `\\x${Array.from(value, (byte) =>
                byte.toString(16).padStart(2, "0"),
            ).join("")}`;
        } else if (Array.isArray(value)) {
            text = `{${value
                .map((item) => formatCell(item, maxCellChars))
                .join(",")}}`;
        } else if (typeof value === "object") {
            text = JSON.stringify(value);
        } else {
            text = String(value);
        }

        text = text
            .replace(/\r\n/g, "\\n")
            .replace(/\n/g, "\\n")
            .replace(/\r/g, "\\r")
            .replace(/\t/g, "\\t");

        if (displayWidth(text) > maxCellChars) {
            text = `${[...text].slice(0, maxCellChars).join("")}…`;
        }

        return text;
    }

    /**
     * Renders a psql-style ASCII table for one result set, stopping once the
     * rendered table would exceed maxOutputChars. Returns the text and whether
     * rows were omitted.
     */
    function formatTable(fields, rows, maxOutputChars) {
        const maxCellChars = 500;
        const names = fields.map((field) => String(field.name ?? ""));
        const widths = names.map((name) => displayWidth(name));
        const numeric = names.map(() => true);
        const seen = names.map(() => false);
        const values = [];
        let truncated = false;

        const rowLabel = (count) =>
            `(${count} ${count === 1 ? "row" : "rows"})`;
        // The count of every row, also when not all of them are shown.
        const footer = rowLabel(rows.length);
        const lineWidth = (columnWidths) =>
            columnWidths.reduce((total, width) => total + width, 0) +
            columnWidths.length * 3;

        for (const row of rows) {
            const raw = names.map((name, index) =>
                Array.isArray(row) ? row[index] : row?.[name],
            );
            const cells = raw.map((value) => formatCell(value, maxCellChars));
            const nextWidths = cells.map((cell, column) =>
                Math.max(widths[column], displayWidth(cell)),
            );
            const nextCount = values.length + 1;

            // Header + separator + rows, plus the footer and newlines.
            const nextTotal =
                (2 + nextCount) * lineWidth(nextWidths) +
                displayWidth(footer) +
                (nextCount + 2);

            if (values.length > 0 && nextTotal > maxOutputChars) {
                truncated = true;
                break;
            }

            values.push(cells);
            nextWidths.forEach((width, column) => {
                widths[column] = width;
            });

            raw.forEach((value, column) => {
                if (value === null || value === undefined) {
                    return;
                }
                seen[column] = true;
                if (typeof value === "number" || typeof value === "bigint") {
                    return;
                }
                if (NUMBER_TYPES.has(fields[column].dataTypeID)) {
                    return;
                }
                if (typeof value === "string" && NUMERIC_RE.test(value)) {
                    return;
                }
                numeric[column] = false;
            });
        }

        const rightAligned = numeric.map(
            (isNumeric, column) => isNumeric && seen[column],
        );
        const pad = (text, width, right) => {
            const fill = " ".repeat(Math.max(0, width - displayWidth(text)));
            return right ? fill + text : text + fill;
        };
        const line = (cells) =>
            cells
                .map(
                    (cell, column) =>
                        ` ${pad(cell, widths[column], rightAligned[column])} `,
                )
                .join("|")
                .replace(/\s+$/, "");

        const output = [line(names)];
        output.push(widths.map((width) => "-".repeat(width + 2)).join("+"));
        for (const row of values) {
            output.push(line(row));
        }
        output.push(footer);

        return { text: output.join("\n"), truncated };
    }

    /** psql-style command tag for statements that do not return rows. */
    function formatCommandTag(result) {
        if (typeof result.tag === "string") {
            return result.tag; // as Postgres sent it, such as "CREATE TABLE"
        }
        const command =
            typeof result.command === "string"
                ? result.command.toUpperCase()
                : "";
        if (!command) {
            return "";
        }

        let count = 0;
        if (Number.isFinite(result.rowCount)) {
            count = result.rowCount;
        } else if (Number.isFinite(result.affectedRows)) {
            count = result.affectedRows;
        }

        if (command === "INSERT") {
            return `INSERT 0 ${count}`;
        }
        if (
            command === "UPDATE" ||
            command === "DELETE" ||
            command === "MERGE" ||
            command === "COPY"
        ) {
            return `${command} ${count}`;
        }
        return command;
    }

    /** Formats a single PGlite result, staying within the console's budget. */
    function formatResult(result, maxOutputChars) {
        const fields = Array.isArray(result.fields) ? result.fields : [];
        if (fields.length === 0) {
            return { text: formatCommandTag(result), truncated: false };
        }

        const rows = Array.isArray(result.rows) ? result.rows : [];
        return formatTable(fields, rows, maxOutputChars);
    }

    /* --------------------------------------------------------------------- */
    /* PGlite runtime                                                        */
    /* --------------------------------------------------------------------- */

    // Known-good fallback. The latest PGlite release is resolved at startup;
    // if it cannot be resolved or loaded, this version is used instead.
    const FALLBACK_RUNTIME_VERSION = "0.5.14";

    const META_HELP = `
  \\?               show this help
  \\l               list databases
  \\c [name]        connect to another database
  \\dn              list schemas
  \\d [schema]      list relations (tables, views, indexes) in a schema`;

    const DEFAULT_DATABASE = "postgres";

  const LIST_DATABASES_SQL = `
    select
      datname as name,
      pg_get_userbyid(datdba) as owner,
      pg_encoding_to_char(encoding) as encoding
    from pg_database
    order by datname`;

  const LIST_SCHEMAS_SQL = `
    select
       n.nspname as name,
       pg_get_userbyid(n.nspowner) as owner
    from pg_namespace n
    order by 1`;

  const LIST_RELATIONS_SQL = `
    select c.relname as name,
      case c.relkind
        when 'r' then 'table'
        when 'i' then 'index'
        when 'S' then 'sequence'
        when 't' then 'TOAST table'
        when 'v' then 'view'
        when 'm' then 'materialized view'
        when 'c' then 'composite type'
        when 'f' then 'foreign table'
        when 'p' then 'partitioned table'
        when 'I' then 'partitioned index'
        else c.relkind::text
      end as type
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = coalesce(nullif($1, ''), current_schema())`;

    let runtime = null;
    let runtimeVersion = null;
    let platformVersion = null;

    // PGlite binds an instance to a single database, so switching databases
    // means starting a new instance on the same cluster. The cluster is kept
    // as a compressed dump in memory while the switch happens.
    let loader = null;
    let currentDatabase = DEFAULT_DATABASE;

    let forceFallback = false;
    let triedFallback = false;
    let attemptedVersion = null;
    let importAttempt = 0;

    function formatError(error) {
        const message =
            error && error.message ? error.message : String(error);
        const lines = [
            /^error\b/i.test(message) ? message : `ERROR:  ${message}`,
        ];

        if (error && error.detail && !message.includes(error.detail)) {
            lines.push(`DETAIL:  ${error.detail}`);
        }
        if (error && error.hint && !message.includes(error.hint)) {
            lines.push(`HINT:  ${error.hint}`);
        }

        return `${lines.join("\n")}\n`;
    }

    function formatNotice(notice) {
        const severity = (notice.severity || "NOTICE").toUpperCase();
        return `${severity}:  ${notice.message || ""}\n`;
    }

    function streamNotice(api, notice) {
        api.write(formatNotice(notice), "notice");
    }

    /** Options shared by every PGlite call that renders rows. */
    function queryOptions(api) {
        return {
            rowMode: "array",
            onNotice: (notice) => streamNotice(api, notice),
        };
    }

    /**
     * Writes a result set as a psql-style block. Returns false when the
     * output budget has run out, so nothing more should be written.
     */
    function writeResult(api, result) {
        if (api.remainingOutput() <= 0) {
            api.markTruncated();
            return false;
        }

        const { text, truncated } = formatResult(
            result,
            api.remainingOutput(),
        );
        if (text) {
            api.write(`${text}\n`, "stdout");
        }
        if (truncated) {
            api.markTruncated();
            return false;
        }
        return true;
    }

    /** Writes each result set as a psql-style block. */
    function writeResults(api, results) {
        for (const result of results) {
            if (!writeResult(api, result)) {
                return;
            }
        }
    }

    /**
     * Runs SQL as psql shows it: results, notices and an error in the order
     * Postgres sends them, values in Postgres's own text (dates in the
     * session's time zone, BC dates, arrays, json), and whole command tags.
     */
    async function runSQL(sql, api) {
        let messages;
        try {
            ({ messages } = await runtime.execProtocol(
                loader.protocol.serialize.query(sql),
                { throwOnError: false },
            ));
        } catch (error) {
            api.write(formatError(error), "stderr");
            return;
        }

        let result = null; // the statement whose rows are arriving
        for (const message of messages) {
            switch (message.name) {
                case "rowDescription":
                    result = { fields: message.fields, rows: [] };
                    break;
                case "dataRow":
                    result?.rows.push(message.fields);
                    break;
                case "commandComplete":
                    if (!writeResult(api, { ...result, tag: message.text })) {
                        return;
                    }
                    result = null;
                    break;
                case "notice":
                    streamNotice(api, message);
                    break;
                case "error":
                    api.write(formatError(message), "stderr");
                    result = null;
                    break;
            }
        }
    }

    async function renderQuery(sql, params, api, emptyNote) {
        try {
            const result = await runtime.query(sql, params, queryOptions(api));
            if (emptyNote && result.rows.length === 0) {
                api.note(emptyNote);
                return;
            }
            writeResults(api, [result]);
        } catch (error) {
            api.write(formatError(error), "stderr");
        }
    }

    function setPrompt(database) {
        engine.prompt = `${database}=#`;
        engine.continuationPrompt = `${database}-#`;
    }

    /** psql folds unquoted identifiers to lower case; quoted ones are kept. */
    function databaseName(argument) {
        const quoted = /^"([\s\S]*)"$/.exec(argument);
        if (quoted) {
            return quoted[1];
        }
        if (/\s/.test(argument)) {
            return null;
        }
        return argument.toLowerCase();
    }

    async function createPGliteInstance(options) {
        if (typeof loader.PGlite.create === "function") {
            return await loader.PGlite.create(options ?? {});
        }
        const instance = new loader.PGlite(options ?? {});
        await instance.waitReady;
        return instance;
    }

    /** Refuses databases that are missing or not accepting connections. */
    async function databaseInfo(name) {
        const result = await runtime.query(
            "select datallowconn from pg_database where datname = $1",
            [name],
        );
        return result.rows[0] ?? null;
    }

    /** Reopens the cluster on another database, carrying the data across. */
    async function connectDatabase(argument, api) {
        const name = databaseName(argument);
        if (!name) {
            api.write("\\c: expected a single database name.\n", "stderr");
            return;
        }

        if (name === currentDatabase) {
            api.note(`You are already connected to database "${name}".`);
            return;
        }

        try {
            const info = await databaseInfo(name);
            if (!info) {
                api.write(
                    `ERROR:  database "${name}" does not exist\n`,
                    "stderr",
                );
                return;
            }
            if (!info.datallowconn) {
                api.write(
                    `ERROR:  database "${name}" is not currently accepting connections\n`,
                    "stderr",
                );
                return;
            }
        } catch (error) {
            api.write(formatError(error), "stderr");
            return;
        }

        api.note(`Connecting to database "${name}"…`);

        let dump;
        try {
            dump = await runtime.dumpDataDir("auto");
        } catch (error) {
            api.write(formatError(error), "stderr");
            return;
        }

        const previous = currentDatabase;
        try {
            await runtime.close();
        } catch (error) {
            console.warn("Couldn't close the previous PGlite instance.", error);
        }

        try {
            runtime = await createPGliteInstance({
                loadDataDir: dump,
                database: name,
            });
        } catch (error) {
            api.write(formatError(error), "stderr");
            // Reopen the previous database so the console stays usable.
            try {
                runtime = await createPGliteInstance({
                    loadDataDir: dump,
                    database: previous,
                });
                api.note(`Stayed connected to database "${previous}".`);
            } catch (restoreError) {
                runtime = null;
                api.write(formatError(restoreError), "stderr");
            }
            return;
        }

        currentDatabase = name;
        setPrompt(name);
        api.note(`You are now connected to database "${name}".`);
    }

    async function showConninfo(api) {
        try {
            const result = await runtime.query(
                "select current_database() as database, current_user as username",
            );
            const { database, username } = result.rows[0];
            api.note(
                `You are connected to database "${database}" as user "${username}".`,
            );
        } catch (error) {
            api.write(formatError(error), "stderr");
        }
    }

    async function runMetaCommand(source, api) {
        const match = /^\\([^\s]+)(?:\s+([\s\S]*))?$/.exec(source.trim());
        if (!match) {
            api.write("invalid command. Use \\? for help.\n", "stderr");
            return;
        }

        const name = match[1].replace(/\+$/, "");
        const argument = (match[2] || "").trim();

        switch (name) {
            case "?":
                api.write(`${META_HELP}\n`, "stdout");
                return;
            case "l":
                await renderQuery(LIST_DATABASES_SQL, [], api);
                return;
            case "c":
            case "connect":
                if (argument) {
                    await connectDatabase(argument, api);
                } else {
                    await showConninfo(api);
                }
                return;
            case "dn":
                await renderQuery(
                    LIST_SCHEMAS_SQL,
                    [],
                    api,
                    "Did not find any schemas.",
                );
                return;
            case "d":
                await renderQuery(
                    LIST_RELATIONS_SQL,
                    [argument],
                    api,
                    argument
                        ? `Did not find any relations in schema "${argument}".`
                        : "Did not find any relations in the current schema.",
                );
                return;
            default:
                api.write(
                    `invalid command \\${name}. Use \\? for help.\n`,
                    "stderr",
                );
        }
    }

    async function initRuntime(api, fallback) {
        let version = null;

        const resolveStep = api.addStep("Resolve the latest PGlite release");
        if (fallback) {
            version = FALLBACK_RUNTIME_VERSION;
            api.complete(
                resolveStep,
                `Using PGlite ${version} (latest failed)`,
            );
        } else {
            api.activate(resolveStep);
            try {
                version = await api.resolveLatestNpmVersion(
                    "@electric-sql/pglite",
                    "PGlite",
                );
                api.complete(resolveStep, `Resolved PGlite ${version} (latest)`);
            } catch (error) {
                console.warn(
                    `Couldn't resolve the latest PGlite; using ${FALLBACK_RUNTIME_VERSION}.`,
                    error,
                );
                version = FALLBACK_RUNTIME_VERSION;
                forceFallback = true;
                api.complete(
                    resolveStep,
                    `Using PGlite ${version} (latest lookup failed)`,
                );
            }
        }

        attemptedVersion = version;

        const baseUrl = `https://cdn.jsdelivr.net/npm/@electric-sql/pglite@${version}/dist`;
        const steps = api.addSteps([
            `Download the PGlite ${version} loader from cdn.jsdelivr.net`,
            "Download pglite.wasm, pglite.data, and initdb.wasm (~18 MB), then start PostgreSQL",
            "Verify the PostgreSQL server",
        ]);

        api.activate(steps[0]);
        // A failed dynamic import is cached in the module map, so retries use
        // a distinct URL. The relative wasm/data URLs still resolve normally.
        const loaderUrl = `${baseUrl}/index.js${
            importAttempt === 0 ? "" : `?retry=${importAttempt}`
        }`;
        importAttempt += 1;

        loader = await import(loaderUrl);
        api.complete(steps[0], `Downloaded the PGlite ${version} loader`);

        api.activate(steps[1]);
        const instance = await createPGliteInstance();
        api.complete(
            steps[1],
            "Downloaded the runtime, started PostgreSQL",
        );

        api.activate(steps[2]);
        const result = await instance.query("select version() as version");

        // A second, trivial round-trip before declaring the REPL ready.
        await instance.query("select 1");

        const detectedVersion =
            result.rows[0].version.match(/^PostgreSQL\s+(\S+)/)?.[1] ||
            result.rows[0].version;

        runtime = instance;
        runtimeVersion = version;
        platformVersion = detectedVersion;
        currentDatabase = DEFAULT_DATABASE;
        setPrompt(DEFAULT_DATABASE);
        api.complete(steps[2], `Verified PostgreSQL ${platformVersion}`);
    }

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    const engine = {
        prompt: "postgres=#",
        continuationPrompt: "postgres-#",
        inputLabel: "SQL statement",
        indentAfter: /[([{][ \t]*$/,
        placeholder: "Initialising Postgres…",
        unavailablePlaceholder: "Postgres unavailable",
        initTitle: "PGlite initialisation",
        initErrorMessage:
            "Couldn't start PGlite. Check your connection and try again.",
        clearNote:
            "Console cleared. Tables and data from this session are still defined.",
        meta: 'built with <a href="https://pglite.dev/" target="_blank" rel="noopener noreferrer">PGlite</a> <span class="repl-sep" aria-hidden="true">·</span> runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',

        async init(api) {
            try {
                await initRuntime(api, forceFallback);
            } catch (error) {
                // If the latest release failed to load, retry once with the
                // known-good fallback release.
                if (
                    !triedFallback &&
                    attemptedVersion !== FALLBACK_RUNTIME_VERSION
                ) {
                    triedFallback = true;
                    forceFallback = true;
                    api.resetInit();
                    await initRuntime(api, true);
                    return;
                }
                throw error;
            }
        },

        isIncomplete(source) {
            return !source.trim().startsWith("\\") && needsMoreInput(source);
        },

        async submit(source, api) {
            if (!runtime) {
                throw new Error("Postgres is not ready.");
            }

            const trimmed = source.trim();
            if (trimmed.startsWith("\\")) {
                // Accept the psql habit of ending meta-commands with a
                // semicolon, even though psql itself does not need one.
                await runMetaCommand(trimmed.replace(/;\s*$/, ""), api);
                return {};
            }

            const incomplete = needsMoreInput(source);
            if (incomplete) {
                return { incomplete: true };
            }

            await runSQL(source, api);
            return {};
        },

        welcome() {
            return [
                `PGlite ${runtimeVersion} · PostgreSQL ${platformVersion} ready. Use `,
                { code: "\\?" },
                " for help.",
            ];
        },
    };

    global.createReplConsole(engine);
})(window);
