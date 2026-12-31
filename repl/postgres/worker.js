/*
 * The server of the Postgres REPL: PGlite in a worker.
 *
 * Postgres runs a statement in one go. On the page's own thread a long one
 * would freeze the page, and PGlite has no way to cancel it. A worker can be
 * ended in the middle of a statement. The next one opens the same saved
 * databases, which recover as they do after a power cut.
 *
 *   const server = Repl.startPostgresServer();
 *   await server.call(name, argument)
 *       One of `operations` below, one at a time. Rejects if it fails.
 *   server.isBusy()
 *       Is a call running?
 *   server.end(reason?)
 *       Ends the worker. A running call rejects with the reason; without one
 *       it stays pending forever.
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    // The worker's own program. Only its text is used here, so it can't refer
    // to anything outside of itself.
    function runServer() {
        let db = null;
        let protocol = null;

        // How the server ends every statement.
        const ANSWERS = ["commandComplete", "emptyQuery", "error"];

        const operations = {
            // The options are those of PGlite.create(), with an ArrayBuffer
            // for a Blob, and the address of its loader.
            async open({ loaderUrl, fsBundle, loadDataDir, ...options }) {
                const pglite = await import(loaderUrl);
                protocol = pglite.protocol.serialize;
                db = await pglite.PGlite.create({
                    ...options,
                    fsBundle: asBlob(fsBundle),
                    loadDataDir: loadDataDir && asBlob(loadDataDir),
                });
            },

            // Runs one statement and resolves to { replies, status }. rows is
            // the input of a COPY FROM STDIN. An error in the SQL is a reply;
            // a rejection means that the server itself broke down. status is
            // that of the transaction: I (none), T (open), E (open, failed).
            async query({ sql, rows, maxChars }) {
                const { messages } = await db.execProtocol(
                    encode(sql, rows),
                    { throwOnError: false, syncToFs: false },
                );
                // After a crash, such as from endless recursion, PGlite goes
                // on as if nothing had happened. Only the answer is missing.
                if (!messages.some(({ name }) => ANSWERS.includes(name))) {
                    throw new Error("PostgreSQL crashed");
                }
                return {
                    replies: toReplies(messages, maxChars),
                    status: messages.at(-1).status,
                };
            },

            // Writes the databases to the browser's storage. query() doesn't,
            // since it takes far longer than most statements.
            async save() {
                try {
                    await db.syncToFs();
                } catch (error) {
                    // Most likely there is no space left.
                    throw new Error(
                        `This couldn't be saved in the browser: ${error.message}`,
                    );
                }
            },

            copyDataDirectory: () => db.dumpDataDir("none"),

            async exportSQL({ toolsUrl }) {
                const { pgDump } = await import(toolsUrl);
                // It can't put back an empty search path, changes other
                // settings, and leaves its read-only transaction open.
                await db.exec("reset all");
                try {
                    return await pgDump({ pg: db });
                } finally {
                    await db.exec("rollback; reset all");
                }
            },
        };

        // WebKit can't read a Blob in the worker of a page that was opened from
        // disk. PGlite wants nothing else from one.
        const asBlob = (bytes) => ({ arrayBuffer: async () => bytes });

        // A COPY FROM STDIN that gets no answer ends the server. So there is
        // always one, which the server ignores after any other statement.
        function encode(sql, rows) {
            const messages = [protocol.query(sql)];
            if (rows !== undefined) {
                messages.push(
                    protocol.copyData(new TextEncoder().encode(rows)),
                    protocol.copyDone(),
                );
            }
            messages.push(
                protocol.copyFail(
                    'put the rows on the lines after it, and "\\." on the last one',
                ),
            );
            const length = messages.reduce((sum, part) => sum + part.length, 0);
            const bytes = new Uint8Array(length);
            let position = 0;
            for (const part of messages) {
                bytes.set(part, position);
                position += part.length;
            }
            return bytes;
        }

        // What the page shows of the server's messages. A million rows would
        // take seconds to send, and a huge value could crash the page, so it
        // gets no more than it can show, and the number of rows.
        function toReplies(messages, maxChars) {
            const decoder = new TextDecoder();
            const replies = [];
            let result = null;
            let chars = 0;
            for (const message of messages) {
                switch (message.name) {
                    case "rowDescription":
                        result = {
                            name: "table",
                            fields: message.fields,
                            rows: [],
                            rowCount: 0,
                        };
                        break;
                    case "dataRow":
                        result.rowCount++;
                        if (chars <= maxChars) {
                            result.rows.push(
                                message.fields.map(
                                    (text) => text && text.slice(0, maxChars),
                                ),
                            );
                            chars += message.length;
                        }
                        break;
                    case "copyOutResponse":
                        result = { name: "copy", text: "" };
                        break;
                    case "copyData":
                        if (result.text.length <= maxChars) {
                            result.text += decoder.decode(message.chunk);
                        }
                        break;
                    case "commandComplete":
                        replies.push(result ?? { name: "tag", text: message.text });
                        result = null;
                        break;
                    case "error":
                    case "notice":
                    case "notification":
                        // Of an Error, only the message would arrive.
                        replies.push({ ...message, message: message.message });
                        break;
                }
            }
            return replies;
        }

        self.onmessage = async ({ data: { name, argument } }) => {
            try {
                self.postMessage({ result: await operations[name](argument) });
            } catch (error) {
                self.postMessage({ error: error?.message || String(error) });
            }
        };
    }

    // From a Blob, because a page that was opened from disk can't start a
    // worker from a file.
    const workerUrl = URL.createObjectURL(
        new Blob([`(${runServer})();`], { type: "text/javascript" }),
    );

    Repl.startPostgresServer = function startPostgresServer() {
        const worker = new Worker(workerUrl);
        let running = null;

        worker.onmessage = ({ data: { result, error } }) => {
            const { resolve, reject } = running;
            running = null;
            if (error === undefined) {
                resolve(result);
            } else {
                reject(new Error(error));
            }
        };

        return {
            call(name, argument) {
                return new Promise((resolve, reject) => {
                    running = { resolve, reject };
                    worker.postMessage({ name, argument });
                });
            },
            isBusy: () => running !== null,
            end(reason) {
                worker.terminate();
                if (reason) {
                    running?.reject(reason);
                }
            },
        };
    };
})(window);
