"""One connection from a private Unix socket (systemd Accept=yes).

All target coordinates are fixed locally at installation, never supplied by a
build. The remote action can only start the cached, already paired node once.
"""
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import signal
import socket
import stat
import struct
import sys
import time


def require(ok):
    if not ok:
        raise SystemExit('Orch: invalid resident request or device')


def private(path, directory=False):
    info = path.lstat()
    require((stat.S_ISDIR if directory else stat.S_ISREG)(info.st_mode) and
            info.st_uid == os.getuid() and not info.st_mode & 0o077)
    return info


def sha(data):
    return hashlib.sha256(data).hexdigest()


def serve(conn, origin, workspace, node, launcher, binary):
    require(conn.family == socket.AF_UNIX and struct.unpack('3i', conn.getsockopt(
        socket.SOL_SOCKET, socket.SO_PEERCRED, 12))[1] == os.getuid())
    require(re.fullmatch(r'https://[a-z0-9.-]+(?::[0-9]{1,5})?', origin) and
            re.fullmatch(r'orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}', node) and
            all(re.fullmatch('[a-f0-9]{64}', value) for value in (workspace, launcher, binary)))
    identity = sha('\n'.join((origin, workspace, node, launcher, binary)).encode())
    conn.settimeout(5)
    with conn.makefile('rb') as stream:
        line = stream.readline(1025)
    require(len(line) <= 1024 and line.endswith(b'\n'))
    msg = json.loads(line)
    require(isinstance(msg, dict) and msg.get('identity') == identity and
            isinstance(msg.get('nonce'), str) and re.fullmatch('[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}', msg['nonce']))
    action = msg.get('action')
    require(action in ('inspect', 'resume') and set(msg) == {'action', 'nonce', 'identity', 'expires'} |
            ({'heartbeat'} if action == 'resume' else set()))
    now = int(time.time()*1000)
    require(type(msg['expires']) is int and now < msg['expires'] <= now+120000)
    root = Path.home().resolve(strict=True) / '.orch' / node
    private(root.parent, True)
    private(root, True)
    state, exe = root/'node.json', root/('orch-node-'+binary)
    require(0 < private(state).st_size <= 16384 and 0 < private(exe).st_size <= 24*1024*1024)
    script = Path(__file__).resolve().with_name('cloud-launch.py')
    require(sha(script.read_bytes()) == launcher and sha(exe.read_bytes()) == binary and os.access(exe, os.X_OK))
    lock = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        require(int(time.time()*1000) < msg['expires'])
        if action == 'inspect':
            conn.sendall(json.dumps(dict(msg, ok=True)).encode()+b'\n')
            return
        stamp = msg['heartbeat']
        require(type(stamp) is int and 0 < stamp <= now)
        # Also fence multiple schedulers or restoration of an older queue.
        with (root/f'resident-{stamp}.claim').open('x') as record:
            record.write(msg['nonce'])
            record.flush()
            os.fsync(record.fileno())
        os.fsync(lock)
    finally:
        os.close(lock)

    def started(digest):
        conn.sendall(json.dumps(dict(msg, ok=True, launcherHash=digest)).encode()+b'\n')
        conn.close()

    launch = runpy.run_path(str(script))['launch']
    require(int(time.time()*1000) < msg['expires'])
    signal.signal(signal.SIGALRM, signal.default_int_handler)
    signal.alarm(210)
    launch(origin+'/w/'+workspace, node, binary, '--managed', resident=started)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        with socket.socket(fileno=0) as connection:
            serve(connection, *sys.argv[1:])
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise SystemExit('Orch: resident unavailable ('+type(error).__name__+')') from None
