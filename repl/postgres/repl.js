/*
 * The Postgres REPL: PostgreSQL in WebAssembly, through PGlite.
 *
 * This file is the engine for the console: see ../console.js for what an
 * engine is. sql.js reads and lays out SQL, worker.js runs the server.
 *
 * Databases are kept in this browser (in IndexedDB). Only one tab can use them
 * at a time, or changes would be lost, so other tabs work in memory. After
 * every command the changes are saved. That makes it safe to end the server at
 * any time, which is how a command is stopped and how another database is
 * opened: PGlite serves only one.
 */
(function (global) {
    "use strict";

    const { Repl } = global;
    const { sql } = Repl;

    // Not the latest release, as saved databases depend on it: PGlite can't
    // open those of another major version of PostgreSQL. To update to such a
    // version, first give visitors a way to take their databases along.
    const PGLITE_VERSION = "0.6.4"; // PostgreSQL 19
    // The release of pglite-tools that is made for exactly this PGlite.
    const TOOLS_VERSION = "0.5.4";
    const NPM_URL = "https://cdn.jsdelivr.net/npm/@electric-sql";
    const PGLITE_URL = `${NPM_URL}/pglite@${PGLITE_VERSION}/dist`;
    const TOOLS_URL = `${NPM_URL}/pglite-tools@${TOOLS_VERSION}/dist/pg_dump.js`;
    // The size of the three files below, unpacked.
    const RUNTIME_BYTES = 16_108_697;

    const STORAGE_NAME = "postgres-repl";
    const DEFAULT_DATABASE = "postgres";

    // Why a command is over although the server didn't finish it.
    const STOPPED = new Error("Stopped, and connected again.");
    const BROKEN = new Error("PostgreSQL broke down, and was started again.");

    let ui = null;
    let server = null;
    // What PGlite needs, downloaded once for all servers.
    let runtime = null;

    let isStarted = false;
    let ownsStorage = false;
    // Is this server's data kept? Not in a second tab, for example.
    let isSaved = false;
    let database = DEFAULT_DATABASE;
    // Of the transaction: I (none), T (open) or E (open, failed).
    let status = "I";
    let serverVersion = "";
    // One line for every column, as after \x.
    let isExpanded = false;

    /* --------------------------------------------------------------------- */
    /* Server                                                                */
    /* --------------------------------------------------------------------- */

    async function downloadRuntime(onProgress) {
        const received = {};
        const download = async (name) => {
            const file = await Repl.download(`${PGLITE_URL}/${name}`, {
                onProgress(bytes) {
                    received[name] = bytes;
                    const sum = Object.values(received).reduce((a, b) => a + b);
                    onProgress(sum / RUNTIME_BYTES);
                },
            });
            return file.arrayBuffer();
        };
        const [pglite, initdb, fsBundle] = await Promise.all(
            ["pglite.wasm", "initdb.wasm", "pglite.data"].map(download),
        );
        return {
            pgliteWasmModule: await WebAssembly.compile(pglite),
            initdbWasmModule: await WebAssembly.compile(initdb),
            fsBundle,
        };
    }

    // Starts a server for a database, and ends the one before. copy: the bytes
    // of a data directory to start from, for what is only in memory.
    async function openDatabase(name, copy) {
        server?.end();
        server = Repl.startPostgresServer();
        await call("open", {
            loaderUrl: `${PGLITE_URL}/index.js`,
            ...runtime,
            database: name,
            dataDir: isSaved ? `idb://${STORAGE_NAME}` : undefined,
            loadDataDir: copy,
        });
        database = name;
        status = "I";
    }

    // For calls that only fail if the server is stopped or breaks down.
    async function call(name, argument) {
        try {
            return await server.call(name, argument);
        } catch (error) {
            if (error === STOPPED) {
                throw error;
            }
            console.error(error);
            throw BROKEN;
        }
    }

    // Runs one statement and resolves to the server's replies.
    async function query(text, { rows, maxChars = Infinity } = {}) {
        const answer = await call("query", { sql: text, rows, maxChars });
        status = answer.status;
        return answer.replies;
    }

    async function save() {
        if (!isSaved) {
            return;
        }
        if (status === "I") {
            // Without this, the numbers of serial columns jump ahead by up to
            // 32 when the databases are opened again.
            await query("checkpoint");
        }
        await server.call("save");
    }

    async function startAgain(reason) {
        try {
            await openDatabase(isSaved ? database : DEFAULT_DATABASE);
        } catch {
            isStarted = false;
            ui.died("Couldn't start PostgreSQL again.");
            return;
        }
        const kept = isSaved
            ? "What this command changed is undone. Everything committed before is still there."
            : "This tab's tables were only in memory, and are gone.";
        ui.note(`${reason.message} ${kept}`);
    }

    let lastTurn = Promise.resolve();
    // A command or an action is running that can be stopped.
    let canStop = false;

    // Runs a command, or an action of the panel, when the one before is over.
    function inTurn(task) {
        const run = async () => {
            if (!isStarted) {
                throw new Error("Postgres isn't running.");
            }
            canStop = true;
            const hadFailed = status === "E";
            try {
                await task();
                if (status === "E" && !hadFailed) {
                    ui.note("The transaction has failed. End it with rollback; to go on.");
                }
            } catch (error) {
                if (error !== STOPPED && error !== BROKEN) {
                    throw error;
                }
                canStop = false;
                await startAgain(error);
            } finally {
                canStop = false;
                showPrompt();
            }
        };
        lastTurn = lastTurn.then(run, run);
        return lastTurn;
    }

    // As in psql, with a mark for an open transaction, and for a failed one.
    function showPrompt() {
        const mark = { I: "", T: "*", E: "!" }[status];
        ui.setPrompt(`${database}=${mark}#`, `${database}-${mark}#`);
    }

    async function interrupt() {
        if (!canStop || !server.isBusy()) {
            return;
        }
        if (!isSaved) {
            const question =
                "This tab's tables are only in memory. Stopping deletes them. Stop?";
            if (!global.confirm(question)) {
                return;
            }
            // The answer may have arrived while the question was open.
            await new Promise((resolve) => setTimeout(resolve));
        }
        if (canStop && server.isBusy()) {
            server.end(STOPPED);
        }
    }

    /* --------------------------------------------------------------------- */
    /* Statements                                                            */
    /* --------------------------------------------------------------------- */

    // Runs a script as psql does: one statement after the other, also after an
    // error. Each is a transaction of its own unless the script says otherwise.
    // Resolves to the number of statements and errors. quiet: without tags
    // such as "INSERT 0 1".
    async function runScript(script, { quiet = false } = {}) {
        const parts = sql.splitScript(script);
        let errors = 0;
        for (const { command, sql: text, rows } of parts) {
            if (command) {
                await runCommand(command);
            } else {
                const replies = await query(text, {
                    rows,
                    maxChars: ui.remainingOutput(),
                });
                replies.forEach((reply) => showReply(reply, text, quiet));
                errors += replies.filter(({ name }) => name === "error").length;
            }
        }
        await save();
        return { statements: parts.length, errors };
    }

    function showReply(reply, text, quiet) {
        switch (reply.name) {
            case "table":
                showResult(reply);
                break;
            case "copy":
                ui.write(reply.text);
                break;
            case "tag":
                if (!quiet) {
                    ui.write(`${reply.text}\n`);
                }
                break;
            case "notice":
                ui.write(sql.formatMessage(reply), "notice");
                break;
            case "error":
                ui.write(sql.formatMessage(reply, text), "stderr");
                break;
            case "notification":
                ui.write(
                    `Notification on "${reply.channel}": ${reply.payload || "(empty)"}\n`,
                    "notice",
                );
                break;
        }
    }

    function showResult(result) {
        const format = isExpanded ? sql.formatRecords : sql.formatTable;
        const { text, shown } = format(result, ui.remainingOutput());
        // Records are for narrow screens, so they may wrap.
        ui.write(text, isExpanded ? "stdout" : "table");
        if (shown < result.rowCount) {
            ui.markTruncated();
        }
    }

    /* --------------------------------------------------------------------- */
    /* Backslash commands                                                    */
    /* --------------------------------------------------------------------- */

    const COMMAND_HELP = [
        ["\\?", "Show these commands"],
        ["\\l", "List databases"],
        ["\\c NAME", "Connect to another database"],
        ["\\dn", "List schemas"],
        ["\\d", "List tables, views and sequences"],
        ["\\d NAME", "Describe a table, or list a schema"],
        ["\\dt \\dv \\di", "List only tables, views or indexes"],
        ["\\x", "One line per column, for wide rows"],
        ["\\conninfo", "Show the connection"],
    ];

    const LIST_DATABASES = `
        select datname as name, pg_get_userbyid(datdba) as owner,
            pg_encoding_to_char(encoding) as encoding
        from pg_database
        order by 1`;

    const LIST_SCHEMAS = `
        select nspname as name, pg_get_userbyid(nspowner) as owner
        from pg_namespace
        where nspname !~ '^pg_' and nspname <> 'information_schema'
        order by 1`;

    // By the letter that lists them: \dt, \dv and so on.
    const RELATION_KINDS = { t: "rp", v: "v", m: "m", i: "iI", s: "S" };

    const RELATION_TYPE = `
        case c.relkind
            when 'r' then 'table'
            when 'p' then 'partitioned table'
            when 'v' then 'view'
            when 'm' then 'materialized view'
            when 'i' then 'index'
            when 'I' then 'partitioned index'
            when 'S' then 'sequence'
            when 'f' then 'foreign table'
            when 'c' then 'composite type'
            when 't' then 'TOAST table'
        end`;

    // Those that need no schema in front, or those of a name or a schema.
    const listRelations = (kinds, name) => `
        select n.nspname as schema, c.relname as name, ${RELATION_TYPE} as type
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where strpos(${sql.quote(kinds)}, c.relkind::text) > 0
            and ${
                name
                    ? `${sql.quote(name)} in (n.nspname, c.relname)`
                    : `pg_table_is_visible(c.oid) and n.nspname <> 'pg_catalog'`
            }
        order by 1, 2`;

    const findRelation = (name) => `
        select c.oid, ${RELATION_TYPE}, n.nspname, c.relname
        from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where c.oid = to_regclass(${sql.quote(name)})`;

    const listColumns = (oid) => `
        select a.attname as column,
            format_type(a.atttypid, a.atttypmod) as type,
            case when a.attnotnull then 'not null' end as nullable,
            case
                when a.attidentity <> '' then 'generated as identity'
                when a.attgenerated <> ''
                    then 'generated as ' || pg_get_expr(d.adbin, d.adrelid)
                else pg_get_expr(d.adbin, d.adrelid)
            end as default
        from pg_attribute a
            left join pg_attrdef d on d.adrelid = a.attrelid and d.adnum = a.attnum
        where a.attrelid = ${oid} and a.attnum > 0 and not a.attisdropped
        order by a.attnum`;

    // Not the "not null" ones, which are in the list of columns.
    const listConstraints = (oid) => `
        select conname as constraint, pg_get_constraintdef(oid) as definition
        from pg_constraint
        where conrelid = ${oid} and contype <> 'n'
        order by 1`;

    // Not those that belong to a constraint.
    const listIndexes = (oid) => `
        select indexrelid::regclass as index, pg_get_indexdef(indexrelid) as definition
        from pg_index
        where ${oid} in (indrelid, indexrelid)
            and not exists (select from pg_constraint where conindid = indexrelid)
        order by 1`;

    // Names are in lower case, unless they are quoted.
    function plainName(argument) {
        const quoted = /^"(.*)"$/s.exec(argument);
        return quoted ? quoted[1].replaceAll('""', '"') : argument.toLowerCase();
    }

    // Runs a query of ours and shows the result, or `none` if it is empty.
    async function showQuery(text, none = "") {
        const replies = await query(text);
        const [{ rows }] = replies;
        if (rows?.length === 0) {
            if (none) {
                ui.note(none);
            }
        } else {
            replies.forEach((reply) => showReply(reply, text));
        }
    }

    async function describe(argument) {
        const [{ rows: [relation] = [] }] = await query(findRelation(argument));
        if (!relation) {
            await showQuery(
                listRelations("rpvmSf", plainName(argument)),
                `Didn't find a table or a schema named ${argument}.`,
            );
            return;
        }
        const [oid, type, schema, name] = relation;
        ui.write(`${type} ${schema}.${name}\n`);
        await showQuery(listColumns(oid));
        await showQuery(listConstraints(oid));
        await showQuery(listIndexes(oid));
    }

    async function connect(argument) {
        if (status === "E") {
            // Nothing works in a failed transaction, and it is lost anyway.
            await query("rollback");
        }
        const name = plainName(argument);
        const [{ rows: [found] = [] }] = await query(
            `select datallowconn from pg_database where datname = ${sql.quote(name)}`,
        );
        if (!found) {
            ui.write(`ERROR:  database "${name}" does not exist\n`, "stderr");
            return;
        }
        if (found[0] === "f") {
            ui.write(`ERROR:  database "${name}" doesn't accept connections\n`, "stderr");
            return;
        }

        const previous = database;
        await save();
        const copy = isSaved
            ? undefined
            : await (await call("copyDataDirectory")).arrayBuffer();
        try {
            await openDatabase(name, copy);
        } catch (error) {
            if (error === STOPPED) {
                throw error;
            }
            ui.write(`ERROR:  database "${name}" can't be opened\n`, "stderr");
            await openDatabase(previous, copy);
        }
        showConnection();
    }

    function showConnection() {
        const place = isSaved ? "saved in this browser" : "only in memory";
        ui.note(`You are connected to database "${database}", ${place}.`);
    }

    async function runCommand(line) {
        // People end these with a semicolon too, and psql adds a + for more
        // detail, which there isn't here.
        const [, name, argument] = /^\\(\S*?)\+?(?:\s+(.*?))?[\s;]*$/s.exec(line);
        const kinds = /^d([tvmis])$/.exec(name);
        if (kinds) {
            // psql's way to say "all in this schema"
            const schema = argument?.replace(/\.\*$/, "");
            await showQuery(
                listRelations(RELATION_KINDS[kinds[1]], schema && plainName(schema)),
                "Didn't find any.",
            );
            return;
        }

        switch (name) {
            case "?":
                ui.write(
                    COMMAND_HELP.map(
                        ([keys, effect]) => `${keys.padEnd(12)}${effect}\n`,
                    ).join(""),
                );
                break;
            case "l":
                await showQuery(LIST_DATABASES);
                break;
            case "c":
            case "connect":
                if (argument) {
                    await connect(argument);
                } else {
                    showConnection();
                }
                break;
            case "conninfo":
                showConnection();
                break;
            case "dn":
                await showQuery(LIST_SCHEMAS);
                break;
            case "d":
                if (argument) {
                    await describe(argument);
                } else {
                    await showQuery(
                        listRelations("rpvmSf"),
                        "There are no tables yet.",
                    );
                }
                break;
            case "x":
                isExpanded = argument ? argument === "on" : !isExpanded;
                ui.note(`Expanded display is ${isExpanded ? "on" : "off"}.`);
                break;
            case "q":
                ui.note("There is nothing to quit. Just close the tab.");
                break;
            case "restrict":
            case "unrestrict":
                break; // around what pg_dump writes; nothing to do here
            default:
                ui.write(`Unknown command \\${name}. Try \\? for help.\n`, "stderr");
        }
    }

    /* --------------------------------------------------------------------- */
    /* Panel                                                                 */
    /* --------------------------------------------------------------------- */

    // What the visitor has changed with SET, to be put back after something
    // that changes settings itself, as pg_dump and the scripts it writes do.
    async function readSettings() {
        const replies = await query(
            "select name, setting from pg_settings where source = 'session'",
        );
        return replies.find(({ name }) => name === "table")?.rows ?? [];
    }

    async function restoreSettings(settings) {
        await query("reset all");
        for (const [name, value] of settings) {
            await query(
                `select set_config(${sql.quote(name)}, ${sql.quote(value)}, false)`,
            );
        }
    }

    async function runFiles(files) {
        for (const file of files) {
            if (!file.name.endsWith(".sql")) {
                ui.note(`Can't open ${file.name}. Only .sql files work here.`);
                continue;
            }
            await inTurn(async () => {
                ui.note(`Running ${file.name}…`);
                const settings = await readSettings();
                const { statements, errors } = await runScript(await file.text(), {
                    quiet: true,
                });
                await restoreSettings(settings);
                ui.note(
                    `Ran ${file.name}. Statements: ${statements}, errors: ${errors}.`,
                );
            });
        }
    }

    const openFile = {
        label: "Open a .sql file",
        detail: "Runs it in the database you are connected to",
        run: async () => runFiles(await Repl.pickFiles()),
    };

    const exportDatabase = {
        label: "Export as SQL",
        detail: "The database you are connected to, as pg_dump writes it",
        run: () =>
            inTurn(async () => {
                if (status !== "I") {
                    throw new Error("End the open transaction first, with commit or rollback.");
                }
                const settings = await readSettings();
                let file;
                try {
                    file = await server.call("exportSQL", { toolsUrl: TOOLS_URL });
                } catch (error) {
                    if (error !== STOPPED) {
                        await restoreSettings(settings);
                    }
                    throw error;
                }
                await restoreSettings(settings);
                Repl.saveFile(`${database}.sql`, file);
            }),
    };

    const deleteDatabases = {
        label: "Delete saved databases",
        danger: "Delete all databases and tables that are saved in this browser? This can't be undone.",
        async run() {
            server?.end();
            await new Promise((resolve, reject) => {
                const request = global.indexedDB.deleteDatabase(
                    `/pglite/${STORAGE_NAME}`,
                );
                request.onsuccess = resolve;
                request.onerror = () => reject(request.error);
            });
            ui.reload();
        },
    };

    /* --------------------------------------------------------------------- */
    /* Completion                                                            */
    /* --------------------------------------------------------------------- */

    // The visitor's tables and columns, and the words of SQL.
    const LIST_NAMES = `
        with relations as (
            select c.oid, c.relname
            from pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname !~ '^pg_' and n.nspname <> 'information_schema'
        )
        select quote_ident(relname), 'name' from relations
        union
        select quote_ident(attname), 'name'
        from pg_attribute join relations on oid = attrelid
        where attnum > 0 and not attisdropped
        union
        select word, 'word' from pg_get_keywords()`;

    async function complete(text, caret) {
        const [typed] = /[\w$]*$/.exec(text.slice(0, caret));
        if (!typed) {
            return null;
        }
        let rows = [];
        // In a failed transaction there are no answers.
        if (status !== "E") {
            await inTurn(async () => {
                [{ rows = [] }] = await query(LIST_NAMES);
            });
        }
        // After \d only names make sense.
        const isCommand = /^\s*\\\S+\s/.test(text);
        const isUpper = typed === typed.toUpperCase();
        return Repl.completeName(
            typed,
            rows
                .filter(([, kind]) => kind === "name" || !isCommand)
                .map(([name, kind]) =>
                    kind === "word" && isUpper ? name.toUpperCase() : name,
                ),
        );
    }

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    async function start() {
        const claim = await Repl.claimStorage("postgres");
        ownsStorage = claim === "ours";
        isSaved = ownsStorage;

        const [downloading, starting] = ui.steps([
            `Download PGlite ${PGLITE_VERSION} from cdn.jsdelivr.net`,
            "Start PostgreSQL",
        ]);
        downloading.start();
        runtime = await downloadRuntime((share) =>
            downloading.progress(`${Math.round(100 * share)} %`),
        );
        downloading.done(`Downloaded PGlite ${PGLITE_VERSION}`);

        starting.start();
        let problem = {
            ours: "",
            elsewhere: "Postgres is open in another tab.",
            unavailable: "This browser can't keep databases for this page.",
        }[claim];
        try {
            await openDatabase(DEFAULT_DATABASE);
        } catch (error) {
            if (!isSaved) {
                throw error;
            }
            // From disk, this always happens in WebKit.
            problem =
                global.location.protocol === "file:"
                    ? "This browser can't keep databases for a page that was opened from disk."
                    : `Couldn't open the databases saved in this browser. If that happens again after a reload, delete them under "more" to start over.`;
            isSaved = false;
            await openDatabase(DEFAULT_DATABASE);
        }
        const [{ rows }] = await query("show server_version");
        serverVersion = rows[0][0];
        starting.done(`Started PostgreSQL ${serverVersion}`);
        isStarted = true;
        if (problem) {
            ui.write(
                `${problem} This tab works in memory: its tables go when you leave.\n`,
                "notice",
            );
        }
    }

    const NO_WHERE =
        "Without a where this changes every row. Add one, or end it with a semicolon.";

    Repl.createConsole({
        name: "postgres",
        prompt: "postgres=#",
        continuationPrompt: "postgres-#",
        inputLabel: "SQL statement",
        indentAfter: /[([{][ \t]*$/,
        downloadSize: "about 5 MB",
        clearNote: "Cleared. Your tables are still there.",
        get restartNote() {
            return isSaved
                ? "Saved databases stay. Open transactions and temporary tables go."
                : "This tab's tables are only in memory, and go.";
        },
        meta: 'built with <a href="https://pglite.dev/" target="_blank" rel="noopener noreferrer">PGlite</a> · runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',
        keys: [
            "\\", ";", "*", "=", "'", '"', "_", "%", "<", ">", "|", "$",
        ],
        exit: "\\q",
        examples: [
            "create table notes (id serial primary key, body text);",
            "insert into notes (body) values ('hello') returning *;",
            "\\d notes",
        ],
        help: COMMAND_HELP,
        get actions() {
            return [
                openFile,
                exportDatabase,
                ...(ownsStorage ? [deleteDatabases] : []),
            ];
        },

        start(api) {
            ui = api;
            lastTurn = start();
            return lastTurn;
        },
        welcome() {
            return [
                `PostgreSQL ${serverVersion} is ready. `,
                isSaved ? "Your tables are kept in this browser. " : "",
                { code: "\\?" },
                " lists the commands.",
            ];
        },
        // A forgotten where can't be undone. Run and Ctrl+Enter mean it.
        isIncomplete: (source, { explicit }) =>
            sql.isUnfinished(source) ||
            (!explicit && sql.changesEveryRow(source) && NO_WHERE),
        complete,
        addFiles: runFiles,
        run: (source) => inTurn(() => runScript(source)),
        interrupt,
    });
})(window);
