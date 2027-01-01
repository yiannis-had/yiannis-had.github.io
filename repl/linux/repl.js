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
 *
 * The page registers this file as its service worker too (watchImage):
 * there, without a document, it only counts the image's bytes, which the
 * kernel's worker fetches, and passes them on untouched.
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
    // Of the kernel when unpacked, only for the progress.
    const KERNEL_BYTES = 13_346_400;
    const IMAGE_URL = new URL(IMAGE_NAME, global.location.href).href;
    // For a page opened from disk, or served without the image.
    const SITE_IMAGE_URL = `https://www.yiannis.cy/repl/linux/${IMAGE_NAME}`;
    const IMAGE_PART_BYTES = 256 * 1024;
    // The image's distro header, at its start: its magic and its length.
    const IMAGE_HEADER_BYTES = 128;
    // How long the page waits for its service worker to take it.
    const CONTROLLER_WAIT_MS = 4000;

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
    // One for all shells, also those of root.
    const HISTORY_FILE = "/home/user/.bash_history";
    // Ctrl+U first, to drop what a program was sent and didn't read.
    const RUN_COMMAND = "\x15. /run/repl/run\r";

    /*
     * Runs at every start. The shell reads kw-*.sh files, also when it isn't
     * a login shell (sudo su).
     *
     * run: \033c empties the terminal, and marker C says that the command's
     * own output starts, and from which shell. A history file that root made
     * would be closed to the user.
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
     * look: says what runs in front of a shell ($1), as "name;waits;secret;
     * interactive;process group". It follows programs that have a terminal of
     * their own for what they run, such as sudo. Of several programs it means
     * the one that waits, or else the first; if that is a shell or sudo, the
     * newest. A program waits if it reads the terminal
     * (system call 63), or waits for anything (22, 72, 73) while it handles
     * each key itself, as line editors do. It asks for a secret if the
     * terminal handles the line but doesn't show it.
     *
     * Python's simple prompt leaves the indentation to the visitor. The new one
     * adds its own, which can't be seen in the console's input.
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
printf '\033c\033]133;C;%s\a' "$$"
{
    [ -e ${HISTORY_FILE} ] || install -o user -g user -m 600 /dev/null ${HISTORY_FILE}
    cat ${INPUT_FILE} >> ${HISTORY_FILE}
} 2>/dev/null
(exit $_repl_status)
. ${INPUT_FILE}
END
        cat > /run/repl/look <<'END'
awk -v shell="$1" '
    {
        pid = $1
        sub(/^.*\) /, "")
        parent[pid] = $2; group[pid] = $3; tty[pid] = $5; front[pid] = $6
    }
    END {
        here = tty[shell]
        do {
            leader = ""
            for (pid in tty) if (tty[pid] == here) leader = front[pid]
            next_one = ""
            for (pid in tty)
                if (tty[pid] && tty[pid] != here && tty[parent[pid]] == here && group[parent[pid]] == leader)
                    next_one = tty[pid]
            if (next_one) here = next_one
        } while (next_one && ++steps < 9)
        printf "%s %s", here % 256, leader
        for (pid in tty) if (tty[pid] == here && group[pid] == leader) printf " %s", pid
        printf "\n"
    }
' /proc/[0-9]*/stat 2>/dev/null | {
    read -r number leader pids
    tty=/dev/pts/$number waits= secret= interactive= raw=
    case $(stty -a -F "$tty") in
        *-icanon*) raw=1 interactive=1 ;;
        *" -echo "*) secret=1 ;;
    esac
    front=$leader newest=0
    for pid in $pids; do
        [ "$pid" -gt "$newest" ] && newest=$pid
    done
    case $(cat "/proc/$leader/comm") in bash | sh | sudo | '') front=$newest ;; esac
    for pid in $pids; do
        was=$waits
        read -r call fd _ < "/proc/$pid/syscall"
        case $call in
            63) case $(readlink "/proc/$pid/fd/$((fd))") in "$tty" | /dev/tty) waits=1 ;; esac ;;
            22 | 72 | 73) [ "$raw" ] && waits=1 ;;
        esac
        [ "$waits" != "$was" ] && front=$pid
    done
    name=$(cat "/proc/$front/comm")
    [ "$(tr '\0' ' ' < "/proc/$front/cmdline")" = "$name " ] && interactive=1
    echo "$name;$waits;$secret;$interactive;$leader"
} 2>/dev/null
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
export PAGER=cat PYTHON_BASIC_REPL=1
history() {
    case $1 in -c) : > ${HISTORY_FILE} ;; *) cat -n ${HISTORY_FILE} ;; esac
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
    // How soon to look at the program after it has printed or got something,
    // how often at most, and how seldom while nothing happens.
    const LOOK_DELAY_MS = 150;
    const LOOK_PAUSE_MS = 500;
    const MAX_LOOK_DELAY_MS = 8000;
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
    // The process ID of the shell that runs the command.
    let shellId = "";
    // Does the command take input yet?
    let takesInput = false;
    // The next look at the program in front, when it is due, and the last one.
    let lookTimer = 0;
    let lookDue = Infinity;
    let lastLook = 0;
    // Counts what makes the result of an earlier look worthless.
    let changes = 0;
    // What was entered in programs, by their names.
    const histories = new Map();
    // Ctrl+C came before the command had started.
    let stopEarly = false;
    let printedBytes = 0;
    // Until the visitor was told otherwise.
    let wasOnline = true;
    // What had been printed when a program was found to ignore Ctrl+C.
    let ignoredAt = -1;

    function type(text) {
        shell?.write(text).catch(() => {});
    }

    function sendLine(text) {
        type(text.replaceAll("\n", ENTER) + ENTER);
        const isCommand = reader.history === ui.commandHistory;
        if (isCommand && text.trim()) {
            machine
                .exec("sh", ["-c", `cat >> ${HISTORY_FILE}`], { input: `${text}\n` })
                .catch(console.error);
        }
        // What comes next may be a password: keep nothing until the next look.
        changes++;
        takeInput({ asks: reader.asks, name: reader.name });
        lookSoon();
    }

    let reader = null;

    function takeInput(found) {
        reader = { ...found, onText: sendLine, onKey: sendKey };
        ui.takeInput(reader);
    }

    function lookSoon(delay = LOOK_DELAY_MS) {
        const now = performance.now();
        const due = Math.max(now + delay, lastLook + LOOK_PAUSE_MS);
        if (!takesInput || due >= lookDue) {
            return;
        }
        clearTimeout(lookTimer);
        lookDue = due;
        lookTimer = setTimeout(() => {
            lookDue = Infinity;
            lastLook = due;
            // It fails if the machine stops meanwhile.
            look(delay).catch(console.debug);
        }, due - now);
    }

    function stopLooking() {
        clearTimeout(lookTimer);
        lookDue = Infinity;
        takesInput = false;
        changes++;
    }

    // What the script `look` says of the program in front.
    async function findFront() {
        const { stdout } = await machine.exec("sh", ["/run/repl/look", shellId], {
            user: "root",
        });
        return stdout.trim().split(";");
    }

    // Finds out which program is in front, and whether it waits for input.
    async function look(delay) {
        const changesBefore = changes;
        const [name, waits, isSecret, isInteractive] = await findFront();
        const history =
            isInteractive && !isSecret ? await historyOf(name) : undefined;
        if (changes !== changesBefore) {
            return;
        }
        takeInput({
            asks: Boolean(waits),
            isSecret: Boolean(isSecret),
            history,
            // The shell itself is no news.
            name: name === "bash" ? "" : name,
            leave: LEAVE_KEYS[name],
        });
        if (!waits) {
            lookSoon(Math.min(2 * delay, MAX_LOOK_DELAY_MS));
        }
    }

    // For those that are hard to guess. vi refuses this if a file has changed,
    // and says what to do.
    const LEAVE_KEYS = {
        nano: "Ctrl+X",
        vi: "Esc :q Enter",
        vim: "Esc :q Enter",
        less: "q",
        man: "q",
        top: "q",
        htop: "q",
        tmux: "Ctrl+B D",
    };
    // These have nothing to save.
    const VIEWERS = ["less", "more", "man", "top", "htop", "watch"];

    // The programs get the signal that their terminal is gone. nano then saves
    // to another file, and vi keeps what it needs for `vi -r`.
    async function closeScreen() {
        const [name, , , , group] = await findFront();
        const question = `Close ${name}? Changes that aren't saved in it may be lost.`;
        if (!/^\d+$/.test(group) || SHELLS.includes(name)) {
            interrupt();
        } else if (VIEWERS.includes(name) || global.confirm(question)) {
            await machine.exec(
                "sh",
                ["-c", 'kill -HUP "-$1"; sleep 1; kill -KILL "-$1" 2>/dev/null', "sh", group],
                { user: "root" },
            );
        }
    }

    const SHELLS = ["bash", "sh", "dash", "zsh", "fish", "ksh"];

    // Many programs keep their own in a file that is called like them, without
    // a version: ~/.python_history, ~/.sqlite_history.
    async function historyOf(name) {
        if (SHELLS.includes(name)) {
            return ui.commandHistory;
        }
        if (!histories.has(name)) {
            const file = `.${name.replace(/[\d.]+$/, "")}_history`;
            const { stdout } = await machine.exec("tail", ["-n", "100", file]);
            const lines = stdout.split("\n").filter(Boolean);
            histories.set(name, Repl.createHistory(lines));
        }
        return histories.get(name);
    }

    // Keys that the console leaves to a program that reads input. The text is
    // what was typed before the key, and goes with it.
    function sendKey(key, { ctrl, text }) {
        lookSoon();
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
            shellId = more;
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
        inputTimer = setTimeout(() => {
            takesInput = true;
            takeInput({});
            lookSoon(0);
        }, INPUT_DELAY_MS);
        if (stopEarly) {
            type(INTERRUPT);
        }
    }

    // The command is over, or the shell is.
    function onPrompt() {
        phase = "ready";
        clearTimeout(inputTimer);
        stopLooking();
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
                lookSoon();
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
        if (navigator.onLine) {
            wasOnline = true;
        } else if (wasOnline) {
            wasOnline = false;
            ui.note(
                "You are offline. Programs are downloaded when they first run, so some don't work until you are back.",
            );
        }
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
        const { insert, choices } = Repl.completeName(typed, names);
        const rest = insert.replace(/[\s'"\\$&|;<>()*?[\]#~`!{}]/g, "\\$&");
        const isWhole = choices.length === 1 && !choices[0].endsWith("/");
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

    // Resolves to the names.
    async function addFiles(files, folder, user) {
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
            const files = await Repl.pickFiles({ multiple: true });
            const names = await addFiles(files, cwd, uid);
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

    async function addToDirectory(files) {
        const names = await addFiles(files, directory, shellUser());
        if (names.length > 0) {
            ui.note(`Added ${names.join(", ")} to ${directory}`);
        }
    }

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

    // The bytes of the image's boot prefetch, from its distro header (at the
    // start of the image), which boot reads first: 0 if there is none. The
    // service worker in this file reads it too.
    function imagePrefetch(bytes) {
        const magic = "KWDISTRO";
        if (bytes.length < IMAGE_HEADER_BYTES) {
            return 0;
        }
        for (let i = 0; i < magic.length; i += 1) {
            if (bytes[i] !== magic.charCodeAt(i)) {
                return 0;
            }
        }
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        if (view.getUint32(8, true) !== 1 || view.getUint32(12, true) < 128) {
            return 0;
        }
        const size = Number(view.getBigUint64(16, true));
        return Math.min(Number(view.getBigUint64(24, true)), size);
    }

    /*
     * The service worker's side (the page registers this file as its worker:
     * see watchImage). A page can't see the kernel worker's requests, so the
     * image's responses come through here: each passes on as it is, and the
     * bytes of the boot prefetch are counted and sent to the pages as they
     * arrive. The page's token in the image URL's fragment says which page.
     */
    function serveImageProgress() {
        // Token -> { loaded, prefetch, reported }: of the pages' tokens in use.
        const images = new Map();

        // Where in the image a response starts: from its Content-Range, or 0
        // for the whole of it. Null if it says neither.
        function startOf(response) {
            const range = /^bytes (\d+)-(\d+)\/(\d+)$/.exec(
                response.headers.get("content-range") ?? "",
            );
            if (range) {
                return Number(range[1]);
            }
            return response.status === 200 ? 0 : null;
        }

        // The response's headers, without a content-encoding the streamed
        // body no longer has.
        function headersOf(response) {
            const headers = new Headers(response.headers);
            if (headers.has("content-encoding")) {
                headers.delete("content-encoding");
                headers.delete("content-length");
            }
            return headers;
        }

        // Tells the pages the share so far: at most ten times a second, and
        // at once when it is whole.
        function report(token, progress) {
            const whole = progress.loaded >= progress.prefetch;
            const now = Date.now();
            if (!whole && now - progress.reported < 100) {
                return;
            }
            progress.reported = now;
            self.clients
                .matchAll({ includeUncontrolled: true, type: "window" })
                .then(
                    (clients) => {
                        for (const client of clients) {
                            client.postMessage({
                                replImage: token,
                                loaded: progress.loaded,
                                total: progress.prefetch,
                            });
                        }
                    },
                    () => {},
                );
        }

        // Passes a request on, counting and reporting the bytes of the boot
        // prefetch as they arrive. done() says that the response is over (or
        // was not wrapped).
        async function pass(request, token, done) {
            let response;
            try {
                response = await fetch(request);
            } catch (error) {
                done();
                throw error;
            }
            const start = response.ok && response.body ? startOf(response) : null;
            if (images.size >= 32) {
                images.delete(images.keys().next().value);
            }
            const progress = images.get(token) ?? {
                loaded: 0,
                prefetch: 0,
                reported: 0,
            };
            images.set(token, progress);
            if (
                start === null ||
                (progress.prefetch > 0 && start >= progress.prefetch)
            ) {
                done();
                return response;
            }

            const reader = response.body.getReader();
            const header = new Uint8Array(IMAGE_HEADER_BYTES);
            let seen = 0;
            let at = start;
            const body = new ReadableStream({
                async pull(controller) {
                    let chunk;
                    try {
                        chunk = await reader.read();
                    } catch (error) {
                        controller.error(error);
                        done();
                        return;
                    }
                    if (chunk.done) {
                        controller.close();
                        done();
                        return;
                    }
                    const value = chunk.value;
                    if (start === 0 && seen < IMAGE_HEADER_BYTES) {
                        const take = Math.min(
                            IMAGE_HEADER_BYTES - seen,
                            value.length,
                        );
                        header.set(value.subarray(0, take), seen);
                        seen += take;
                        if (
                            seen === IMAGE_HEADER_BYTES &&
                            progress.prefetch === 0
                        ) {
                            progress.prefetch = imagePrefetch(header);
                            // Chunks before this one, if the header was split, count too.
                            progress.loaded = Math.min(progress.prefetch, at);
                        }
                    }
                    if (progress.prefetch > 0 && at < progress.prefetch) {
                        const end = Math.min(at + value.length, progress.prefetch);
                        progress.loaded = Math.min(
                            progress.prefetch,
                            progress.loaded + end - at,
                        );
                        report(token, progress);
                    }
                    at += value.length;
                    controller.enqueue(value);
                },
                cancel(reason) {
                    done();
                    return reader.cancel(reason);
                },
            });
            return new Response(body, {
                status: response.status,
                statusText: response.statusText,
                headers: headersOf(response),
            });
        }

        self.addEventListener("install", () => {
            self.skipWaiting();
        });

        // The page waits until its worker takes it, so that the kernel's
        // worker, which the page starts, fetches the image through here too.
        self.addEventListener("activate", (event) => {
            event.waitUntil(self.clients.claim());
        });

        self.addEventListener("fetch", (event) => {
            const url = new URL(event.request.url);
            const token = url.hash.startsWith("#repl=")
                ? url.hash.slice("#repl=".length)
                : "";
            if (!token || event.request.method !== "GET") {
                return;
            }
            let done;
            const finished = new Promise((resolve) => {
                done = resolve;
            });
            event.waitUntil(finished);
            event.respondWith(pass(event.request, token, done));
        });
    }

    /*
     * The site's image, as a disk for a page that isn't on the site. unkernel
     * can't read it by itself then: it needs the Content-Range header, which
     * GitHub Pages doesn't let other origins see. The size is known, though,
     * so an answer of the right length will do. Parts stay in memory.
     *
     * onProgress(share) gets how much of the boot prefetch has arrived: the
     * parts it spans are fetched at once, as unkernel fetches them.
     */
    function siteDisk(onProgress) {
        const parts = new Map();
        let prefetch = 0;
        let arrived = 0;
        let prefetching = false;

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
            if (index === 0) {
                prefetch = imagePrefetch(bytes);
            }
            arrived += bytes.length;
            if (prefetch > 0) {
                onProgress?.(Math.min(arrived, prefetch) / prefetch);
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

        // Boot reads the prefetch first: fetching all of it at once saves turns.
        function prefetchBoot() {
            if (prefetching) {
                return;
            }
            prefetching = true;
            getPart(0).then(
                () => {
                    const end = Math.ceil(prefetch / IMAGE_PART_BYTES);
                    for (let index = 1; index < end; index += 1) {
                        getPart(index).catch(() => {});
                    }
                },
                () => {},
            );
        }

        return {
            size: IMAGE_BYTES,
            readOnly: true,
            async read(offset, views) {
                prefetchBoot();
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

    // Tells onProgress(share) how much of the boot prefetch has arrived, for
    // an image that the kernel's worker fetches. A page can't see a worker's
    // requests, so this file, as its service worker (serveImageProgress),
    // counts the image's bytes, for the page whose token is in the image
    // URL's fragment. Resolves to that URL, or to null when the browser has
    // no service worker to count with.
    async function watchImage(onProgress) {
        const workers = navigator.serviceWorker;
        if (!workers || !global.isSecureContext) {
            return null;
        }
        const token = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
        try {
            await workers.register("./repl.js");
            await workers.ready;
            if (!workers.controller) {
                await new Promise((resolve) => {
                    const timer = setTimeout(resolve, CONTROLLER_WAIT_MS);
                    workers.addEventListener(
                        "controllerchange",
                        () => {
                            clearTimeout(timer);
                            resolve();
                        },
                        { once: true },
                    );
                });
            }
            if (!workers.controller) {
                return null;
            }
        } catch (error) {
            console.warn(error);
            return null;
        }
        let shown = 0;
        workers.addEventListener("message", (event) => {
            const { replImage, loaded, total } = event.data ?? {};
            if (replImage !== token || !(total > 0)) {
                return;
            }
            const share = Math.min(1, loaded / total);
            if (share <= shown) {
                return;
            }
            shown = share;
            onProgress(share);
        });
        const url = new URL(IMAGE_URL);
        url.hash = `repl=${token}`;
        return url.href;
    }

    // The image for createKernel(), and whether the kernel can run in a
    // worker: a disk of our own can't be passed to one.
    async function findImage(onProgress) {
        if (!OPENED_FROM_DISK && (await canRead(IMAGE_URL))) {
            // GitHub Pages gives one file different ETags. The name says
            // which image it is.
            const url = await watchImage(onProgress);
            const distro = {
                kind: "http",
                url: url ?? IMAGE_URL,
                ignoreValidator: true,
            };
            return { distro, worker: true };
        }
        if (await canRead(SITE_IMAGE_URL)) {
            return { distro: siteDisk(onProgress), worker: false };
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
        const [load, loadKernel, startUp, open] = ui.steps([
            `Download unkernel ${SHORT_VERSION} and xterm.js from cdn.jsdelivr.net`,
            "Download the kernel (5 MB)",
            "Download Debian's boot files (16 MB) and boot",
            "Start a shell",
        ]);
        // The boot files: the image's prefetch, as it arrives. Parts that
        // arrive after booting are not shown.
        let booting = true;
        const bootFiles = (share) => {
            if (booting) {
                startUp.progress(`${Math.min(99, Math.floor(100 * share))}%`);
            }
        };

        load.start();
        [terminal] = await Promise.all([
            Repl.createTerminal(ui, {
                onInput: type,
                onMarker,
                onResize: (cols, rows) => shell?.resize(cols, rows),
                onClose: () => closeScreen().catch(console.error),
            }),
            loadSdk(),
        ]);
        load.done(`Downloaded unkernel ${SHORT_VERSION} and xterm.js`);

        loadKernel.start();
        image = await findImage(bootFiles);
        const claim = await Repl.claimStorage("linux");
        ownsDisk = claim === "ours";
        try {
            await boot(({ stage, what, loaded, total, done }) => {
                if (stage !== "download") {
                    return;
                }
                if (what === "kernel") {
                    const share = Math.floor((100 * loaded) / KERNEL_BYTES);
                    loadKernel.progress(`${Math.min(99, share)}%`);
                    if (done) {
                        loadKernel.done("Downloaded the kernel");
                        startUp.start();
                    }
                } else if (what === "distro" && total > 0) {
                    bootFiles(loaded / total);
                }
            });
            booting = false;
            startUp.done("Booted Debian GNU/Linux");
            open.start();
            await openShell();
        } catch (error) {
            booting = false;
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
        ui.reload();
    }

    /* --------------------------------------------------------------------- */
    /* Engine                                                                */
    /* --------------------------------------------------------------------- */

    // The page registers this file as its service worker too: without a
    // document it is only the worker's side.
    if (!global.document) {
        serveImageProgress();
        return;
    }

    Repl.createConsole({
        name: "linux",
        prompt: FIRST_PROMPT,
        continuationPrompt: ">",
        inputLabel: "Shell command",
        indentAfter: /(?:(?:^|[\s;])(?:then|do|else)|\bcase\s.*\sin|[{(])[ \t]*$/,
        downloadSize: "about 21 MB",
        clearNote: "Cleared. Files and variables from this session are still there.",
        restartNote: "Files and packages stay, programs and variables don't.",
        meta: 'built with <a href="https://github.com/pithings/unkernel" target="_blank" rel="noopener noreferrer">unkernel</a> · runtime from <a href="https://www.jsdelivr.com/" target="_blank" rel="noopener noreferrer">jsDelivr</a>',
        keys: [
            { label: "ctrl", holds: true },
            { label: "esc", key: "Escape" },
            { label: "ctrl+d", key: "d", ctrl: true },
            "|", "~", ">", "*",
        ],
        exit: "exit",
        examples: ["ls -la /", "cat /etc/os-release", "top", "apt install git"],
        help: [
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
                    run: async () =>
                        addToDirectory(await Repl.pickFiles({ multiple: true })),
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
        addFiles: addToDirectory,
    });
})(self);
