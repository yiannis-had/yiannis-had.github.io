/*
 * The Python side of the Python REPL, as text, because a page opened from disk
 * can't fetch files of its own. repl.js puts these modules into site-packages,
 * so none of their names are among the visitor's.
 *
 *   _repl          runs commands, and lets the page stop them
 *   _repl_plots    matplotlib backend that shows figures in the output
 *
 * Both talk to the page through _repl_page, the object `page` in repl.js.
 *
 * STOPPING. Python runs on the page's own thread, which keeps `import js`
 * useful and the variables alive, but a running command holds up the page.
 * So up to 20 times a second repl.js makes Python believe that a SIGALRM came.
 * The handler, on_tick(), waits for one turn of the browser's event loop,
 * through run_sync(), which suspends the whole Python stack (JSPI, WebAssembly
 * stack switching). In that turn the page draws, scrolls and hears about the
 * stop button.
 *
 *   - What the code waits for, in time.sleep(), input() or a tick, is a task.
 *     stop() cancels it, and wait() turns that into a KeyboardInterrupt.
 *   - Each turn also runs other asyncio tasks. So background tasks advance
 *     while ordinary code runs, which they don't in a normal Python.
 *   - Python looks for signals after every few dozen calls and loop rounds, not
 *     by the clock. So a long call into C, such as sum(range(10**9)) or a large
 *     matrix product, holds up the page until it is over, and a loop of them
 *     for several rounds at a time.
 *   - Without JSPI nothing here waits: only code that uses await can be
 *     stopped, and input() opens the browser's dialog.
 */
(function (global) {
    "use strict";

    const Repl = (global.Repl ??= {});

    Repl.pythonModules = {
        _repl: String.raw`
import ast
import asyncio
import builtins
import codeop
import contextlib
import io
import itertools
import pathlib
import re
import rlcompleter
import shlex
import shutil
import signal
import sys
import time
import traceback
import warnings
import zipfile

import __main__
import _pyodide
import _repl_page as page
import pyodide
import pyodide_js
from pyodide.code import eval_code_async
from pyodide.ffi import can_run_sync, run_sync

# ---------------------------------------------------------------------------
# Waiting and stopping
# ---------------------------------------------------------------------------

# The task of the running command.
command = None
# What tasks wait for while their Python stack is suspended.
waits = {}
# What the visitor has stopped.
interrupted = set()


def can_wait():
    """Can this code be suspended?

    Not when JavaScript has called it directly. And not under pdb, which would
    step into the event loop meanwhile: see without_debugger().
    """
    debugger = sys.gettrace() or sys.monitoring.get_tool(sys.monitoring.DEBUGGER_ID)
    return can_run_sync() and not debugger


@contextlib.contextmanager
def without_debugger():
    """Hides what runs meanwhile from pdb, whichever way it follows the code."""
    monitoring = sys.monitoring
    tool = monitoring.DEBUGGER_ID
    trace = sys.gettrace()
    events = monitoring.get_events(tool) if monitoring.get_tool(tool) else 0
    sys.settrace(None)
    if events:
        monitoring.set_events(tool, 0)
    try:
        yield
    finally:
        if events:
            monitoring.set_events(tool, events)
        sys.settrace(trace)


def wait(awaitable):
    """run_sync() that stop() can end."""
    task = asyncio.current_task()
    waits[task] = future = asyncio.ensure_future(awaitable)
    try:
        result = run_sync(future)
    except asyncio.CancelledError:
        if future not in interrupted:
            raise
    finally:
        waits.pop(task, None)
    # Not only after a CancelledError: it may have been over just before.
    if future in interrupted:
        raise KeyboardInterrupt
    return result


# Everything in Pyodide that waits goes through these: time.sleep(),
# asyncio.run(), requests.
pyodide.ffi.run_sync = pyodide.webloop.run_sync = wait
pyodide.ffi.can_run_sync = pyodide.webloop.can_run_sync = can_wait


def stop():
    """Cancels what the command and the code it started are waiting for.

    They are all waiting, or the page couldn't call this. A task that waits for
    another one is left alone: it gets the KeyboardInterrupt from there.
    """
    tasks = {command, *waits.values()} - waits.keys()
    interrupted.update(tasks)
    for task in tasks:
        task.cancel()


def in_input(frame):
    """Is this the visitor's code, or something it called, except for wait()?

    Pyodide can't suspend its own code, so that must not wait.
    """
    while frame and frame.f_code.co_filename != __file__:
        if frame.f_code.co_filename.startswith(INPUT):
            return True
        frame = frame.f_back
    return False


def on_tick(signum, frame):
    if in_input(frame) and can_wait():
        wait(page.turn())


signal.signal(signal.SIGALRM, on_tick)

# ---------------------------------------------------------------------------
# Input
# ---------------------------------------------------------------------------


class Console(io.RawIOBase):
    """What the visitor types, for input(), help() and sys.stdin."""

    unread = b""

    def readable(self):
        return True

    def readinto(self, buffer):
        if not self.unread:
            # A line with its line break, or nothing at the end of the input.
            if can_run_sync():
                with without_debugger():
                    line = wait(page.readLine())
            else:
                line = page.askForLine()
            self.unread = line.encode()
        count = min(len(buffer), len(self.unread))
        buffer[:count] = self.unread[:count]
        self.unread = self.unread[count:]
        return count


def renew_stdin():
    """Every command starts with an open and empty sys.stdin.

    exit() closes it, and the last command may have left lines unread. One that
    the visitor's code has put there stays.
    """
    is_ours = sys.stdin is sys.__stdin__
    sys.__stdin__ = io.TextIOWrapper(io.BufferedReader(Console()), "utf-8")
    if is_ours:
        sys.stdin = sys.__stdin__


# ---------------------------------------------------------------------------
# Packages
# ---------------------------------------------------------------------------

# %pip is what notebooks use. A plain "pip install" is no valid Python either.
PIP = re.compile(r"\s*(?:[%!]pip3?|pip3?(?=[ \t]+install\b))(.*)")
# Often seen in notebooks. Accepted, but they change nothing here.
PIP_OPTIONS = {"-U", "--upgrade", "-q", "--quiet"}


class PipError(Exception):
    """Shown without a traceback."""


def split_pip(source):
    """What the %pip lines at the start say, and the code after them."""
    lines = []
    while match := PIP.match(source):
        lines.append(match[1])
        source = source[match.end() :]
    return lines, source


async def pip(arguments):
    try:
        action, *words = shlex.split(arguments, comments=True) or [""]
    except ValueError as error:
        raise PipError(f"Can't read this: {error}") from None
    packages = [word for word in words if word not in PIP_OPTIONS]
    if action != "install" or not packages:
        raise PipError("Use %pip install <package>. Other pip commands don't work here.")
    for word in packages:
        if word.startswith("-"):
            raise PipError(f"The option {word} doesn't work here.")

    try:
        if "micropip" not in sys.modules:
            await pyodide_js.loadPackage("micropip")
        import micropip

        # Like pip, replace another version, and say what is going on.
        await micropip.install(packages, reinstall=True, verbose=True)
    except asyncio.CancelledError:
        raise PipError("Stopped.") from None
    except Exception as error:
        reason = str(error).partition("\n")[0]
        if not page.isOnline():
            reason = "You seem to be offline."
        elif isinstance(error, ModuleNotFoundError) and error.name == "micropip":
            # loadPackage() doesn't raise.
            reason = "The installer, micropip, can't be downloaded."
        raise PipError(f"Couldn't install {' '.join(packages)}: {reason}") from None


def package_with(module):
    """The name to install a module by: scikit-learn for sklearn."""
    for package in pyodide_js.lockfile.packages.object_values():
        if module in package.imports:
            return package.name
    return module


# ---------------------------------------------------------------------------
# Commands
# ---------------------------------------------------------------------------

# How inputs are called in tracebacks: "input 1", "input 2".
INPUT = "input "
numbers = itertools.count()

compile_command = codeop.CommandCompiler()
compile_command.compiler.flags |= ast.PyCF_ALLOW_TOP_LEVEL_AWAIT


def needs_more(source, explicit):
    _, source = split_pip(source)
    try:
        # The warnings come when it runs.
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            if compile_command(source, symbol="exec") is None:
                return True
            last = ast.parse(source).body[-1]
    except (IndexError, OverflowError, SyntaxError, ValueError):
        return False  # running it shows what is wrong
    # As at Python's own prompt, a block goes on until a blank line, so that it
    # can get more lines.
    is_block = hasattr(last, "body") or isinstance(last, ast.Match)
    ends_blank = not source.rpartition("\n")[2].strip()
    return is_block and not ends_blank and not explicit


def complete(text):
    """The start of the name that text ends with, and the names it can become.

    None if it doesn't end with a name.
    """
    word = re.search(r"[\w.]*$", text)[0]
    if not word:
        return None
    completer = rlcompleter.Completer(vars(__main__))
    with warnings.catch_warnings():
        warnings.simplefilter("ignore")
        find = completer.attr_matches if "." in word else completer.global_matches
        names = [name.rpartition(".")[2].rstrip() for name in find(word)]
    return word.rpartition(".")[2], names


# matplotlib's own code causes it when a figure is saved, and the visitor can't
# do anything about it.
warnings.filterwarnings("ignore", r"The [xy] parameter as float was deprecated")


async def execute(source):
    global command
    command = asyncio.current_task()
    interrupted.clear()
    if page.begin():
        raise KeyboardInterrupt
    renew_stdin()
    lines, source = split_pip(source)
    for arguments in lines:
        await pip(arguments)
    name = source.strip()
    if name in ("exit", "quit") and name not in vars(__main__):
        builtins.exit()  # as Python's own prompt does
    filename = f"{INPUT}{next(numbers)}"
    value = await eval_code_async(source, vars(__main__), filename=filename)
    sys.displayhook(value)


async def run(source):
    """Runs a command as Python's own prompt does, errors included."""
    hint = None
    try:
        await execute(source)
    except SystemExit as error:
        if isinstance(error.code, str):
            print(error.code, file=sys.stderr)
        hint = "Python is still running. To start fresh, use Restart under more."
    except PipError as error:
        print(error, file=sys.stderr)
    except BaseException as error:
        if command in interrupted and isinstance(error, asyncio.CancelledError):
            error = KeyboardInterrupt().with_traceback(error.__traceback__)
        print_error(error)
        hint = hint_for(error)
    # The visitor's code may have replaced or closed the ones without __.
    sys.__stdout__.flush()
    sys.__stderr__.flush()
    if hint:
        page.note(hint)


# Frames from these files only tell how a command is run.
INTERNALS = (__file__, *pyodide.__path__, *_pyodide.__path__)


def print_error(error):
    def hide_internals(report):
        report.stack[:] = [
            frame for frame in report.stack if not frame.filename.startswith(INTERNALS)
        ]
        for part in (report.__cause__, report.__context__, *(report.exceptions or ())):
            if part:
                hide_internals(part)

    report = traceback.TracebackException.from_exception(error)
    hide_internals(report)
    report.print()


def hint_for(error):
    if (
        isinstance(error, ModuleNotFoundError)
        and error.name
        and "." not in error.name
        and error.name not in sys.stdlib_module_names
    ):
        return f"Try %pip install {package_with(error.name)}"


async def check():
    """Raises if anything above doesn't work in this release of Pyodide.

    Returns whether code that doesn't use await can be stopped.
    """
    assert needs_more("if True:", explicit=True)
    assert not needs_more("if True: pass", explicit=True)
    await execute("await __import__('asyncio').sleep(0)")
    if not can_wait():
        return False
    asyncio.get_running_loop().call_soon(stop)
    try:
        time.sleep(1)
    except KeyboardInterrupt:
        return True
    raise RuntimeError("time.sleep() can't be stopped")


# ---------------------------------------------------------------------------
# Files
# ---------------------------------------------------------------------------

HOME = pathlib.Path.home()


def list_files():
    """[name, bytes] of the visitor's files, the newest first."""
    paths = [
        path
        for path in HOME.rglob("*")
        if path.is_file()
        and not any(
            part.startswith(".") or part == "__pycache__"
            for part in path.relative_to(HOME).parts
        )
    ]
    paths.sort(key=lambda path: path.stat().st_mtime, reverse=True)
    return [(str(path.relative_to(HOME)), path.stat().st_size) for path in paths]


def zip_files():
    data = io.BytesIO()
    with zipfile.ZipFile(data, "w", zipfile.ZIP_DEFLATED) as archive:
        for name, _ in list_files():
            archive.write(HOME / name, name)
    return data.getvalue()


def delete_files():
    for path in HOME.iterdir():
        if path.is_dir() and not path.is_symlink():
            shutil.rmtree(path)
        else:
            path.unlink()
`,

        _repl_plots: String.raw`
import base64
import io

import _repl_page as page
from matplotlib.backend_bases import FigureManagerBase, Gcf
from matplotlib.backends.backend_agg import FigureCanvasAgg


class FigureManager(FigureManagerBase):
    def show(self):
        figure = self.canvas.figure
        image = io.BytesIO()
        # Twice the size, to be sharp on phones and good screens.
        figure.savefig(image, format="png", dpi=2 * figure.dpi)
        page.showPlot(base64.b64encode(image.getvalue()).decode(), figure.bbox.width)
        # As if its window had been closed: what is drawn next is a new figure.
        Gcf.destroy(self)


class FigureCanvas(FigureCanvasAgg):
    manager_class = FigureManager
`,
    };
})(window);
