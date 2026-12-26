"""Fixed Linux SSH entrypoint. Only JSON on stdin contains user data."""
import json
import os
import selectors
import shutil
import signal
import subprocess
import sys
import time


def cpu():
    with open("/proc/stat", encoding="ascii") as data:
        ticks = list(map(int, data.readline().split()[1:9]))
    return sum(ticks), ticks[3] + ticks[4]


def probe():
    total, idle = cpu()
    time.sleep(0.12)
    end, free = cpu()
    with open("/proc/meminfo", encoding="ascii") as data:
        mem = next(int(line.split()[1]) for line in data if line.startswith("MemAvailable:"))
    return dict(cpu=100 * (1 - (free - idle) / max(1, end - total)),
                memory=mem // 1024, disk=shutil.disk_usage(".").free // (1024 ** 3))


def run(argv, timeout):
    # stdin stays open as a liveness channel. No shell or inherited Hub environment.
    deadline = time.monotonic() + timeout
    output = bytearray()
    truncated = False
    with selectors.DefaultSelector() as events:
        events.register(sys.stdin, selectors.EVENT_READ)
        if events.select(0):
            raise SystemExit(1)
        try:
            process = subprocess.Popen(argv, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                                       stderr=subprocess.STDOUT, start_new_session=True)
        except OSError as error:
            return dict(code=127 if isinstance(error, FileNotFoundError) else 126,
                        output="Cannot start command: " + error.strerror, timeout=False, truncated=False)
        try:
            events.register(process.stdout, selectors.EVENT_READ)
            while True:
                if time.monotonic() >= deadline:
                    return dict(timeout=True, output=output.decode("utf-8", "replace"), truncated=truncated)
                for key, _ in events.select(0.2):
                    if key.fileobj is sys.stdin:
                        raise SystemExit(1)
                    data = os.read(key.fd, 65536)
                    if not data:
                        events.unregister(key.fd)
                    available = 32768 - len(output)
                    output.extend(data[:available])
                    truncated |= len(data) > available
                if len(events.get_map()) == 1 and process.poll() is not None:
                    return dict(code=process.returncode, output=output.decode("utf-8", "replace"),
                                truncated=truncated, timeout=False)
        finally:
            if process.returncode is None:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()


if __name__ == "__main__":
    if not sys.platform.startswith("linux"):
        raise SystemExit(1)
    signal.signal(signal.SIGHUP, signal.SIG_IGN)  # Let the EOF path clean up the process group.
    request = json.loads(sys.stdin.buffer.readline(524288))
    os.chdir(request["directory"])
    if os.getcwd() != request["directory"] or not os.access(".", os.R_OK | os.W_OK | os.X_OK):
        raise SystemExit(1)
    result = run(request["argv"], request["timeout"]) if "argv" in request else probe()
    print(json.dumps(result))
