/*
 * The engine of the Linux REPL: Debian GNU/Linux on a kernel in WebAssembly
 * (unkernel). terminal.js shows what it prints.
 *
 * One login shell on a terminal runs every command. The page puts a command
 * in INPUT_FILE and types RUN_COMMAND, so what the shell echoes is always the
 * same and a command can have any length. Invisible markers (OSC 133) tell
 * when a command starts and when the shell is back at its prompt.
 *
 * The files are kept in the browser, for one tab at a time.
 */
(function (global) {
    "use strict";

    const { Repl } = global;

    // Unlike the other runtimes this one is not the latest release: the
    // kernel and the image have to be from the same one. After an update to a
    // newer Debian, visitors who installed packages have to run `apt upgrade`.
    // The deploy workflow reads the version from this line.
    const UNKERNEL_VERSION = "0.3.0-261211-8c60aa6";
    const UNKERNEL_URL = `https://cdn.jsdelivr.net/npm/unkernel@${UNKERNEL_VERSION}/dist/web.mjs`;
    const SHORT_VERSION = UNKERNEL_VERSION.replace(/-.*/, "");

    // Debian's disk image: debian.erofs of this unkernel release, read bit by
    // bit with Range requests. The deploy workflow checks its hash and
    // publishes it next to this page. A new image needs a new name, since the
    // old one may still be in caches, and its size here.
    const IMAGE_NAME = "debian-13.7.erofs";
    const IMAGE_BYTES = 77_791_232;
    const IMAGE_URL = new URL(IMAGE_NAME, global.location.href).href;
    // For a page opened from disk, or served without the image.
    const SITE_IMAGE_URL = `https://www.yiannis.cy/repl/linux/${IMAGE_NAME}`;
    const IMAGE_PART_BYTES = 256 * 1024;

    // A page can't open the machine's internet connections, only fetch
    // packages for it. That takes a mirror that allows any site (CORS), also
    // for files over 6 MB, which most proxies cut off. A relay of our own
    // would only have to be named here. apt checks signatures.
    const APT_HOST = "deb.debian.org";
    const APT_MIRROR = "https://mirrors.sdu.edu.cn";

    // Other connections would need a relay (a Wisp server). An address that
    // can't exist makes them fail at once; with none they take 10 seconds.
    const NO_RELAY = "wss://relay.invalid/";

    const OPENED_FROM_DISK = global.location.protocol === "file:";

    /* --------------------------------------------------------------------- */
    /* Scripts for the machine                                               */
    /* --------------------------------------------------------------------- */

    const INPUT_FILE = "/run/repl/input";
    // Ctrl+U first, to drop what a program was sent and didn't read.
    const RUN_COMMAND = "\x15. /run/repl/run\r";

    /*
     * Runs at every start. The shell reads kw-*.sh files, also when it isn't
     * a login shell (sudo su).
     *
     * run: \033c empties the terminal, and marker C says that the command's
     * own output starts.
     *
     * _repl_prompt: marker P says that the shell is at its prompt. The console
     * draws the prompt. "more" means that the visitor sent something that no
     * program has read, which the shell will run next. The function has a
     * place of its own in PROMPT_COMMAND, so that a ~/.bashrc that sets a
     * prompt doesn't cut the console off. No pager: the console scrolls.
     *
     * command_not_found_handle: the image's own installs the missing command
     * without asking.
     *
     * apt.conf: the mirror refuses the question (a CORS preflight) that the
     * browser asks it before a request with If-Modified-Since, which apt sends
     * if it has an older list, unless that list has no date. And it doesn't
     * go on with a cut-off download, so apt must not ask for the rest.
     */
    const PREPARE = String.raw`
        set -e
        mkdir -p /run/repl
        cat > /run/repl/run <<'END'
_repl_status=$?
printf '\033c\033]133;C\a'
cat ${INPUT_FILE} >> ~/.bash_history
(exit $_repl_status)
. ${INPUT_FILE}
END
        cat > /etc/profile.d/kw-repl.sh <<'END'
_repl_prompt() {
    local more= sign='$'
    read -t 0 && more=more
    [ "$EUID" = 0 ] && sign='#'
    PS1=
    printf '\033]133;P;%s;%s;%s;%s\a' "$more" "$sign" "$HOME" "$PWD"
}
PROMPT_COMMAND=('' _repl_prompt)
HISTFILE=/dev/null
export PAGER=cat
history() {
    case $1 in -c) : > ~/.bash_history ;; *) cat -n ~/.bash_history ;; esac
}
command_not_found_handle() {
    local package answer
    package=$(awk -v name="$1" '$1 == name { print $2; exit }' /usr/lib/kw-commands)
    if [ -n "$package" ]; then
        echo "$1 isn't installed. It is in the package $package." >&2
        [ -t 0 ] && read -rp "Install it? This can download tens of megabytes. [y/N] " answer
        case $answer in [yY]*) ;; *) return 127 ;; esac
    fi
    /usr/local/sbin/kw-apt-install "$1" && "$@"
}
END
        cat > /etc/apt/apt.conf.d/95repl <<'END'
APT::Update::Pre-Invoke { "touch -d @0 /var/lib/apt/lists/*InRelease 2>/dev/null || true"; };
Acquire::http::AllowRanges "false";
END
    `;

    // Runs once per image, so that later changes by the visitor stay. The
    // page can only answer apt's requests if they are plain http. The links
    // are commands (node, claude, ...) that download themselves from
    // elsewhere; without them, the shell installs node and others with apt.
    // vi "compatible" with the original one takes arrow keys for letters. The
    // README is about unkernel's own site.
    const SETUP = `
        set -e
        image=$(cat /usr/lib/kw-image)
        if [ "$(cat /etc/repl-image 2>/dev/null)" = "$image" ]; then exit; fi
        sed -i 's|^URIs: https://|URIs: http://|' /etc/apt/sources.list.d/*.sources
        find /usr/lib/kw/bin -type l -delete
        sed -i 's/^set compatible/set nocompatible/' /etc/vim/vimrc.tiny
        if cmp -s /run/kw-lower/kw/distro/home/user/README /home/user/README; then rm /home/user/README; fi
        echo "$image" > /etc/repl-image
    `;

    // Where the files are when the saved system is too damaged to start.
    const SAVED_HOME = "/data/distros/debian/upper/home/user";
    // A second tab gets a copy of the saved files, in memory, up to this size.
    const MAX_COPY_BYTES = 256 * 2 ** 20;
    const MAX_DOWNLOAD_BYTES = 2 ** 30;

    const SAVE_DELAY_MS = 200;
    const SHELL_TIMEOUT_MS = 20_000;
    const HALT_TIMEOUT_MS = 3000;

    // Text that is entered while a command starts is the next command, and
    // only later input for this one, if it is still running.
    const INPUT_DELAY_MS = 300;
    // How long a program gets to react to Ctrl+C.
    const STOP_TIMEOUT_MS = 2000;

    const FIRST_PROMPT = "~ $";
    const MAX_PATH_CHARS = 32;

    const ENTER = "\r";
    const BACKSPACE = "\x7f";
    const INTERRUPT = "\x03";
    const END_OF_INPUT = "\x04";
    const SUSPEND = "\x1a";

    let ui = null;
    let terminal = null;
    let sdk = null;
    let image = null; // as findImage() returns it
    let ownsDisk = false;
    let machine = null;
    let deleting = false; // the machine stops for good
    let debianVersion = "";
    let pastCommands = [];

    function delay(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    /* --------------------------------------------------------------------- */
    /* Shell                                                                 */
    /* --------------------------------------------------------------------- */

    let shell = null;
    // "ready" at its prompt, "starting" a command, or "running" it.
    let phase = "ready";
    let isRoot = false;
    let directory; // the home directory until the shell says where it is

    // Settles nextPrompt().
    let atPrompt = null;
    // The new shell after `exit`, if it isn't there yet.
    let replacement = null;

    let inputTimer = 0;
    // Ctrl+C came before the command had started.
    let stopEarly = false;
    let printedBytes = 0;
    // What had been printed when a program was found to ignore Ctrl+C.
    let ignoredAt = -1;

    function type(text) {
        shell?.write(text).catch(() => {});
    }

    function sendLine(text) {
        type(text.replaceAll("\n", ENTER) + ENTER);
    }

    // Keys that the console leaves to a program that reads input. The text is
    // what was typed before the key, and goes with it.
    function sendKey(key, { ctrl, text }) {
        if (ctrl) {
            const control = { d: END_OF_INPUT, z: SUSPEND }[key.toLowerCase()];
            if (control) {
                type(text + control);
            }
            return Boolean(control);
        }
        if (key === "Tab" && text.trim()) {
            type(`${text}\t`); // the program may know how to complete it
            return true;
        }
        if (key === "Backspace" && !text) {
            type(BACKSPACE); // text that Tab passed on
            return true;
        }
        return false;
    }

    function onMarker(marker) {
        const [kind, more, sign, home, ...path] = marker.split(";");
        if (kind === "C") {
            onCommandStart();
        } else if (kind === "P" && phase !== "starting") {
            isRoot = sign === "#";
            directory = path.join(";");
            ui.setPrompt(`${shortPath(directory, home)} ${sign}`);
            if (!more) {
                onPrompt();
            }
        }
    }

    function shortPath(path, home) {
        const inHome = path === home || path.startsWith(`${home}/`);
        const text = inHome ? `~${path.slice(home.length)}` : path;
        return text.length > MAX_PATH_CHARS
            ? `…${text.slice(1 - MAX_PATH_CHARS)}`
            : text;
    }

    function onCommandStart() {
        phase = "running";
        terminal.openOutput({ running: true });
        inputTimer = setTimeout(
            () => ui.takeInput(sendLine, sendKey),
            INPUT_DELAY_MS,
        );
        if (stopEarly) {
            type(INTERRUPT);
        }
    }

    // The command is over, or the shell is.
    function onPrompt() {
        phase = "ready";
        clearTimeout(inputTimer);
        terminal.closeOutput();
        terminal.openOutput({ running: false }); // for background jobs
        atPrompt?.();
        atPrompt = null;
    }

    function nextPrompt() {
        return new Promise((resolve) => {
            atPrompt = resolve;
        });
    }

    async function readShell(pty) {
        const reader = pty.output.getReader();
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done) {
                    break;
                }
                printedBytes += value.length;
                saveSoon();
                await terminal.write(value);
            }
        } catch (error) {
            console.error(error);
        }
        await terminal.written();
        if (pty === shell) {
            shell = null;
            replacement = replaceShell(pty).catch((error) => {
                console.error(error);
                ui.write(`${error.message}\n`, "stderr");
            });
            onPrompt();
        }
    }

    // Resolves to whether the shell got to its prompt.
    async function startShell(program, args) {
        const { cols, rows } = terminal;
        const pty = await machine.spawn(program, args, { cols, rows });
        phase = "running"; // until its first prompt
        const started = await Promise.race([
            nextPrompt().then(() => true),
            readShell(pty),
            delay(SHELL_TIMEOUT_MS),
        ]);
        if (started) {
            shell = pty;
        } else {
            await pty.close();
        }
        return Boolean(started);
    }

    async function openShell() {
        ui.setPrompt(FIRST_PROMPT);
        if (await startShell()) {
            return;
        }
        // What the visitor added to ~/.bashrc or ~/.profile may be to blame.
        if (!(await startShell("bash", ["--rcfile", "/dev/null"]))) {
            throw new Error("The shell didn't start.");
        }
        ui.write(
            "The shell didn't start with your ~/.bashrc and ~/.profile, so this one left them out.\n",
            "stderr",
        );
    }

    // After `exit` there is a new shell; after `poweroff`, no machine.
    async function replaceShell(pty) {
        const end = await pty.ended.catch(() => null);
        if (end?.type !== "exit" && end?.type !== "closed") {
            // `poweroff` ends the shell a moment before the machine.
            await Promise.race([
                machine?.exited.catch(() => {}),
                delay(HALT_TIMEOUT_MS),
            ]);
        }
        if (machine) {
            await openShell();
            ui.note("The shell ended. This is a new one: files stay, variables don't.");
        } else if (!deleting) {
            ui.note("The machine stopped. The next command starts it again.");
        }
    }

    // What `bash -n` reports when the input ends too early.
    const UNFINISHED_RE =
        /unexpected end of file|unexpected EOF|unterminated quoted string|end of file unexpected|EOF in backquote|missing '}'/;

    function checkSyntax(source) {
        return machine.exec("bash", ["-n"], { input: `${source}\n` });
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

    async function run(source) {
        stopEarly = false;
        // Either can have ended between two commands.
        await replacement;
        if (!machine) {
            await boot();
        }
        if (!shell) {
            await openShell();
        }

        phase = "starting";
        const over = nextPrompt();
        await writeFile(INPUT_FILE, `${source}\n`, { user: "root" });
        terminal.closeOutput();
        type(RUN_COMMAND);
        await over;
        await replacement;
    }

    function interrupt() {
        if (phase !== "running" || !shell) {
            stopEarly = true;
        } else if (ignoredAt === printedBytes) {
            shell.close();
        } else {
            type(INTERRUPT);
            offerToCloseShell(printedBytes);
        }
    }

    // Some programs ignore Ctrl+C. Closing the shell ends them too. A program
    // that prints something has reacted: "^C" is from the terminal itself.
    async function offerToCloseShell(printedBefore) {
        await delay(STOP_TIMEOUT_MS);
        const reacted = printedBytes - printedBefore > "^C".length;
        if (phase === "running" && !reacted && ignoredAt !== printedBytes) {
            ignoredAt = printedBytes;
            ui.note(
                "It ignores Ctrl+C. Stop it again to close the shell: files stay, variables don't.",
            );
        }
    }

    /* --------------------------------------------------------------------- */
    /* Completion                                                            */
    /* --------------------------------------------------------------------- */

    const WORD_RE = /(?:[^\s\\;|&<>()'"`=]|\\.)*$/;
    const COMMAND_RE = /(?:^|[;|&(\n`]|\b(?:sudo|then|do|else)\s)[ \t]*$/;

    // What the last part of a word can be: a command, or a file.
    async function listNames(before, word) {
        const slash = word.lastIndexOf("/") + 1;
        if (slash === 0 && COMMAND_RE.test(before)) {
            const { stdout } = await machine.exec("sh", [
                "-c",
                'IFS=:; for d in $PATH; do ls -1 "$d"; done 2>/dev/null',
            ]);
            return { typed: word, names: stdout.split("\n") };
        }

        const typed = word.slice(slash);
        const inHome = word.startsWith("~/");
        const path = inHome ? `.${word.slice(1, slash)}` : word.slice(0, slash);
        const { stdout } = await machine.exec("ls", ["-1Ap", "--", path || "."], {
            user: shellUser(),
            cwd: inHome ? undefined : directory,
        });
        const names = stdout
            .split("\n")
            .filter((name) => typed.startsWith(".") || !name.startsWith("."));
        return { typed, names };
    }

    async function complete(text, caret) {
        if (!machine) {
            return null;
        }
        const [quoted] = text.slice(0, caret).match(WORD_RE);
        const before = text.slice(0, caret - quoted.length);
        const word = quoted.replace(/\\(.)/g, "$1");
        const { typed, names } = await listNames(before, word);
        const choices = [...new Set(names)]
            .filter((name) => name && name.startsWith(typed))
            .sort();
        if (choices.length === 0) {
            return { insert: "", choices };
        }

        let common = choices[0];
        for (const choice of choices) {
            while (!choice.startsWith(common)) {
                common = common.slice(0, -1);
            }
        }
        const rest = common
            .slice(typed.length)
            .replace(/[\s'"\\$&|;<>()*?[\]#~`!{}]/g, "\\$&");
        const isWhole = choices.length === 1 && !common.endsWith("/");
        return { insert: isWhole ? `${rest} ` : rest, choices };
    }

    /* --------------------------------------------------------------------- */
    /* Files                                                                 */
    /* --------------------------------------------------------------------- */

    function shellUser() {
        return isRoot ? "root" : undefined;
    }

    // Leaves an existing file alone if told so.
    async function writeFile(path, input, { user, keep = false }) {
        const { exitCode, stderr } = await machine.exec(
            "sh",
            [keep ? "-Cc" : "-c", 'cat > "$1"', "sh", path],
            { input, user },
        );
        if (exitCode !== 0) {
            throw new Error(stderr.trim());
        }
    }

    // Lets the visitor pick files, and resolves to their names.
    async function addFiles(folder, user) {
        const files = await Repl.pickFiles({ multiple: true });
        for (const file of files) {
            const bytes = new Uint8Array(await file.arrayBuffer());
            await writeFile(`${folder}/${file.name}`, bytes, { user, keep: true });
        }
        return files.map((file) => file.name);
    }

    // Programs in the machine that the page answers. What they return is
    // printed, and so is the message of an error.
    const commands = {
        async upload({ cwd, uid }) {
            const names = await addFiles(cwd, uid);
            return names.map((name) => `${name}\n`).join("");
        },

        async download({ args, cwd, uid }) {
            if (args.length === 0) {
                throw new Error("Usage: download FILE...");
            }
            for (const path of args) {
                const { exitCode, stdout, stderr } = await machine.exec(
                    "cat",
                    ["--", path],
                    {
                        cwd,
                        user: uid,
                        encoding: "buffer",
                        maxBuffer: MAX_DOWNLOAD_BYTES,
                    },
                );
                if (exitCode !== 0) {
                    throw new Error(new TextDecoder().decode(stderr).trim());
                }
                Repl.saveFile(path.split("/").at(-1), stdout);
            }
        },
    };

    // Linux takes seconds to write files to its disk, and the tab may be
    // closed by then. So they are saved whenever the output pauses.
    let saveTimer = 0;
    function saveSoon() {
        clearTimeout(saveTimer);
        saveTimer = setTimeout(() => {
            machine?.sync().catch(() => {});
        }, SAVE_DELAY_MS);
    }

    /* --------------------------------------------------------------------- */
    /* Machine                                                               */
    /* --------------------------------------------------------------------- */

    async function loadSdk() {
        sdk = await import(UNKERNEL_URL);
        const support = await sdk.checkSupport();
        if (!support.ok) {
            throw Object.assign(new Error(support.problems.join("\n")), {
                advice: "This browser can't run it. Use Chrome 137, Firefox 153, Safari 27 or later.",
            });
        }
    }

    // Asks for one byte, since a network filter or a simple web server may
    // answer with something else than a part of the file.
    async function canRead(url) {
        try {
            const response = await fetch(url, { headers: { Range: "bytes=0-0" } });
            await response.body?.cancel();
            return response.status === 206;
        } catch (error) {
            console.warn(error);
            return false;
        }
    }

    /*
     * The site's image, as a disk for a page that isn't on the site. unkernel
     * can't read it by itself then: it needs the Content-Range header, which
     * GitHub Pages doesn't let other origins see. The size is known, though,
     * so an answer of the right length will do. Parts stay in memory.
     */
    function siteDisk() {
        const parts = new Map();

        async function fetchPart(index) {
            const start = index * IMAGE_PART_BYTES;
            const end = Math.min(start + IMAGE_PART_BYTES, IMAGE_BYTES);
            const response = await fetch(SITE_IMAGE_URL, {
                headers: { Range: `bytes=${start}-${end - 1}` },
            });
            const bytes = new Uint8Array(await response.arrayBuffer());
            if (response.status !== 206 || bytes.length !== end - start) {
                throw new Error(`Part ${index} of the image can't be read`);
            }
            return bytes;
        }

        function getPart(index) {
            if (!parts.has(index)) {
                const part = fetchPart(index);
                parts.set(index, part);
                part.catch(() => parts.delete(index)); // so it can be tried again
            }
            return parts.get(index);
        }

        return {
            size: IMAGE_BYTES,
            readOnly: true,
            async read(offset, views) {
                for (const view of views) {
                    let filled = 0;
                    while (filled < view.length) {
                        const part = await getPart(Math.floor(offset / IMAGE_PART_BYTES));
                        const from = offset % IMAGE_PART_BYTES;
                        const piece = part.subarray(from, from + view.length - filled);
                        view.set(piece, filled);
                        filled += piece.length;
                        offset += piece.length;
                    }
                }
            },
            write() {
                throw new Error("The image is read-only");
            },
        };
    }

    // The image for createKernel(), and whether the kernel can run in a
    // worker: a disk of our own can't be passed to one.
    async function findImage() {
        if (!OPENED_FROM_DISK && (await canRead(IMAGE_URL))) {
            // GitHub Pages gives one file different ETags. The name says
            // which image it is.
            const distro = { kind: "http", url: IMAGE_URL, ignoreValidator: true };
            return { distro, worker: true };
        }
        if (await canRead(SITE_IMAGE_URL)) {
            return { distro: siteDisk(), worker: false };
        }
        const { host } = new URL(SITE_IMAGE_URL);
        throw Object.assign(new Error("Debian's image can't be read"), {
            advice: `Debian couldn't be downloaded from ${host}. Your network may block it, or you are offline. Files you saved here earlier are safe.`,
        });
    }

    async function boot(onProgress) {
        let saveFailed = false;
        const booted = await sdk.createKernel({
            log: (message) => console.debug(message),
            onProgress,
            // In a worker, a busy machine leaves the page responsive.
            worker: image.worker,
            distro: image.distro,
            disks: [
                {
                    kind: "data",
                    template: "bundled",
                    mode: ownsDisk ? "persistent" : "snapshot",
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
                    ui.write(`${reason} New files are not kept.\n`, "stderr");
                }
            },
            net: {
                kind: "net",
                backend: {
                    kind: "wisp",
                    servers: [NO_RELAY],
                    routes: { [APT_HOST]: APT_MIRROR },
                },
            },
            commands,
        });
        const asRoot = (script) =>
            booted.exec("sh", ["-c", script], { user: "root" });
        const prepared = await asRoot(PREPARE);
        if (prepared.exitCode !== 0) {
            await booted.stop();
            throw new Error(prepared.stderr.trim());
        }
        const setUp = await asRoot(SETUP);
        if (setUp.exitCode !== 0) {
            console.error("Setup failed:", setUp.stderr); // again next time
        }
        machine = booted;
        const forget = () => {
            machine = null;
        };
        booted.exited.then(forget, forget);
    }

    // Says why files made now will be gone later; nothing if they are kept.
    async function storageProblem(claim) {
        const base = await machine.exec("cat", ["/run/kw-base"]);
        if (!/^upper=data$/m.test(base.stdout)) {
            return (
                "Your system is damaged, so this is a temporary one. " +
                `Your files are in ${SAVED_HOME}`
            );
        }
        if (claim === "elsewhere") {
            return "Linux is open in another tab. Files made here are not kept.";
        }
        // With and without a worker, respectively.
        const disks = machine.disks ?? machine.kernel.block.disks;
        if (disks.some((disk) => disk.notice)) {
            return "Files can't be saved in this browser. They are lost when you leave.";
        }
        return "";
    }

    async function start(consoleUi) {
        ui = consoleUi;
        const [load, startUp, open] = ui.steps([
            `Download unkernel ${SHORT_VERSION} and xterm.js from cdn.jsdelivr.net`,
            "Download the kernel (5 MB) and Debian's boot files (16 MB), then boot",
            "Start a shell",
        ]);

        load.start();
        [terminal] = await Promise.all([
            Repl.createTerminal(ui, {
                onInput: type,
                onMarker,
                onResize: (cols, rows) => shell?.resize(cols, rows),
            }),
            loadSdk(),
        ]);
        load.done(`Downloaded unkernel ${SHORT_VERSION} and xterm.js`);

        startUp.start();
        image = await findImage();
        const claim = await Repl.claimStorage("linux");
        ownsDisk = claim === "ours";
        try {
            await boot(({ stage, loaded }) => {
                if (stage === "download") {
                    startUp.progress(`${(loaded / 1e6).toFixed(1)} MB`);
                }
            });
            startUp.done("Downloaded the kernel and booted Debian GNU/Linux");
            open.start();
            await openShell();
        } catch (error) {
            // Without a stage it is from a program in the machine. A download
            // that failed ("distro" is the image) is no reason to delete
            // anything.
            const { stage = "boot", message } = error;
            if (ownsDisk && stage === "boot" && !message.startsWith("distro:")) {
                error.advice =
                    "Check your connection and try again. If that never helps, your saved system may be damaged: \"Delete all files\" under \"more\" starts over.";
            }
            throw error;
        }

        const [release, past, problem] = await Promise.all([
            machine.exec("cat", ["/etc/debian_version"]),
            machine.exec("sh", ["-c", "tail -n 100 ~/.bash_history"]),
            storageProblem(claim),
        ]);
        debianVersion = release.stdout.trim();
        pastCommands = past.stdout.split("\n").filter(Boolean);
        open.done("Started a shell");
        if (problem) {
            ui.write(`${problem}\n`, "stderr");
        }
    }

    async function deleteAll() {
        deleting = true;
        ui.note("Deleting all files and packages…");
        await machine?.stop();
        await sdk.resetDataDisk();
        global.location.reload();
    }

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    Repl.createConsole({
        name: "linux",
        prompt: FIRST_PROMPT,
        continuationPrompt: ">",
        inputLabel: "Shell command",
        indentAfter: /(?:(?:^|[\s;])(?:then|do|else)|\bcase\s.*\sin|[{(])[ \t]*$/,
        downloadSize: "about 20 MB",
        clearNote: "Cleared. Files and variables from this session are still there.",
        restartNote: "Files and packages stay, programs and variables don't.",
        meta: 'built with <a href="https://github.com/pithings/unkernel" target="_blank" rel="noopener noreferrer">unkernel</a> · runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',
        keys: [
            { label: "ctrl+c", key: "c", ctrl: true },
            { label: "ctrl+d", key: "d", ctrl: true },
            { label: "esc", key: "Escape" },
            "/", "-", "|", "~", "$", ">", "&", "*",
            { label: "ctrl+z", key: "z", ctrl: true },
            { label: "ctrl+x", key: "x", ctrl: true },
        ],
        examples: ["ls -la /", "cat /etc/os-release", "top", "apt install git"],
        help: [
            ["Ctrl+D", "End what you type for a program"],
            ["Ctrl+Z", "Pause a program; fg goes on with it"],
            ["Shift+Tab", "Leave a full-screen program"],
            ["upload", "Put files from this device into the current folder"],
            ["download FILE", "Save a file on this device"],
        ],

        // Only what is possible at the moment, also after a failed start.
        get actions() {
            return [
                machine && {
                    label: "Add files",
                    detail: "To the current folder. The same as upload",
                    async run() {
                        const names = await addFiles(directory, shellUser());
                        if (names.length > 0) {
                            ui.note(`Added ${names.join(", ")} to ${directory}`);
                        }
                    },
                },
                machine && {
                    label: "Download a file",
                    detail: "Type its name after download",
                    run: () => ui.suggest("download "),
                },
                ownsDisk && {
                    label: "Delete all files",
                    detail: "And packages, to start over",
                    async danger() {
                        const { bytes } = await sdk.dataDiskInfo({ bytes: true });
                        const size = (bytes / 1e6).toFixed(1);
                        return `Delete all files and packages (${size} MB)? This can't be undone.`;
                    },
                    run: deleteAll,
                },
            ].filter(Boolean);
        },

        start,
        welcome: () => [
            `Debian GNU/Linux ${debianVersion} on unkernel ${SHORT_VERSION}. Get programs with `,
            { code: "apt install <package>" },
            ".",
        ],
        history: () => pastCommands,
        isIncomplete,
        run,
        interrupt,
        complete,
    });
})(window);
