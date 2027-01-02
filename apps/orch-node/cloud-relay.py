"""Outbound-only agent. Run under an approved supervisor with a finite lease.

No arbitrary command channel: one private socket pair per fixed local launcher
invocation. A failed response or ACK never causes a second launch.
"""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import signal
import socket
import ssl
import stat
import subprocess
import sys
import time
import urllib.request
from urllib.parse import urlsplit


def require(condition):
    if not condition:
        raise SystemExit('Orch: invalid relay configuration or reply')


def private(path, directory=False):
    info = path.lstat()
    require(info.st_uid == os.getuid() and not info.st_mode & 0o077 and
            (stat.S_ISDIR(info.st_mode) if directory else
             stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and 0 < info.st_size <= 65536))
    return path


def now():
    return time.time_ns() // 1_000_000


def request(context, host, port, body, lease):
    wait = min(28, (lease-now())/1000)
    require(wait > 0)
    proxy = urllib.request.getproxies().get('https')
    if proxy and not urllib.request.proxy_bypass(host):
        target = urlsplit(proxy)
        require(target.scheme == 'http' and target.hostname and target.username is None and
                target.path in ('', '/') and not target.query and not target.fragment)
        client = http.client.HTTPSConnection(target.hostname, target.port or 80, context=context, timeout=wait)
        client.set_tunnel(host, port)
    else:
        client = http.client.HTTPSConnection(host, port, context=context, timeout=wait)
    try:
        client.request('POST', '/v1/resident', json.dumps(body).encode(),
                       {'Content-Type': 'application/json', 'Connection': 'close'})
        response = client.getresponse()
        if response.status == 204:
            return None
        if response.status in (409, 429, 502, 503, 504):
            raise ConnectionError('relay unavailable')
        require(response.status == 200 and response.getheader('Content-Type') == 'application/json')
        data = response.read(1025)
        require(len(data) <= 1024 and response.length in (None, 0))
        frame = json.loads(data)
        require(isinstance(frame, dict))
        return frame
    finally:
        client.close()


def acknowledge(local, frame, post):
    local.settimeout(12)
    local.sendall(json.dumps(frame).encode()+b'\n')
    with local.makefile('rb') as stream:
        reply = stream.readline(1025)
    if not reply:
        raise ConnectionError('resident refused')
    require(len(reply) <= 1024 and reply.endswith(b'\n'))
    receipt = json.loads(reply)
    require(isinstance(receipt, dict) and receipt.get('ok') is True and
            all(receipt.get(k) == v for k, v in frame.items()))
    require(post(receipt) is None)


def execute(frame, args, post):
    script = Path(__file__).resolve().with_name('cloud-resident.py')
    local, child = socket.socketpair()
    stopping = False

    def defer_stop(*_):
        nonlocal stopping
        stopping = True

    with local, child:
        # Never interrupt Popen between fork and registration of the child.
        handlers = {s: signal.signal(s, defer_stop) for s in (signal.SIGINT, signal.SIGTERM)}
        worker = None
        try:
            worker = subprocess.Popen([sys.executable, '-I', '-B', str(script), *args],
                                      stdin=child, process_group=0)
            child.close()
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
            if stopping:
                raise KeyboardInterrupt
            try:
                acknowledge(local, frame, post)
            except KeyboardInterrupt:
                raise
            except BaseException:
                # Ambiguous ACK: keep supervising this launch, never redo it.
                worker.wait(timeout=222)
                raise
            worker.wait(timeout=222)
        except subprocess.TimeoutExpired:
            raise SystemExit('Orch: resident did not stop in time') from None
        finally:
            for sig in handlers:
                signal.signal(sig, defer_stop)
            if worker and worker.poll() is None:
                worker.send_signal(signal.SIGINT)  # launcher drains its own node
                try:
                    worker.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    os.killpg(worker.pid, signal.SIGKILL)
                    worker.wait()
            for sig, handler in handlers.items():
                signal.signal(sig, handler)
    if stopping:
        raise KeyboardInterrupt
    return worker.returncode


def run(folder, origin, workspace, node, launcher, binary):
    directory = Path(folder)
    require(directory.is_absolute() and directory.resolve(strict=True) == directory)
    private(directory, True)
    cfg = json.loads(private(directory/'relay.json').read_bytes())
    require(isinstance(cfg, dict) and set(cfg) == {'host', 'port', 'expires'})
    host, port, lease = cfg['host'], cfg['port'], cfg['expires']
    require(isinstance(host, str) and re.fullmatch(r'[a-z0-9][a-z0-9.-]{0,252}', host) and
            type(port) is int and 1 <= port <= 65535 and type(lease) is int and now() < lease)
    context = ssl.create_default_context(cafile=str(private(directory/'server-ca.pem')))
    context.minimum_version = ssl.TLSVersion.TLSv1_3
    context.load_cert_chain(private(directory/'client.pem'), private(directory/'client.key'), password=b'')
    args = [origin, workspace, node, launcher, binary]
    identity = hashlib.sha256('\n'.join(args).encode()).hexdigest()

    def post(body):
        return request(context, host, port, body, lease)

    delay = 1
    while now() < lease:
        try:
            frame = post({'identity': identity})
            if frame is not None:
                require(frame.get('identity') == identity and frame.get('action') in ('inspect', 'resume') and
                        type(frame.get('expires')) is int and frame['expires'] <= lease and now() < frame['expires'])
                # Do not report readiness unless even the latest allowed
                # dispatch can fit its full 120 s admission window.
                if frame['action'] == 'inspect' and frame['expires']+120000 > lease:
                    return
                execute(frame, args, post)
            delay = 1
        except ssl.SSLCertVerificationError:
            raise SystemExit('Orch: relay certificate verification failed') from None
        except (OSError, http.client.HTTPException):
            print('Orch: relay unavailable; polling again without replay', file=sys.stderr, flush=True)
            time.sleep(max(0, min(delay, (lease-now())/1000)))
            delay = min(delay*2, 30)


if __name__ == '__main__':
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    try:
        run(*sys.argv[1:])
    except KeyboardInterrupt:
        pass
    except (OSError, ValueError, TypeError, KeyError) as error:
        raise SystemExit('Orch: relay unavailable ('+type(error).__name__+')') from None
