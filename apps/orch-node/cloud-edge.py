"""Finite, outbound-only resident for an already paired Linux cloud device."""
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import runpy
import signal
import ssl
import sys
import time
import urllib.error


here = Path(__file__).resolve().parent
relay = runpy.run_path(str(here/'cloud-relay.py'))
require, private, now = (relay[k] for k in ('require', 'private', 'now'))


def bind_supervisor(pid):
    # Only the actual foreground parent can be bound. Never adopt a new
    # parent if the original supervisor exited while Python was starting.
    require(sys.platform == 'linux' and pid > 1 and os.getppid() == pid)
    import ctypes
    prctl = ctypes.CDLL(None).prctl
    prctl.argtypes = [ctypes.c_int] + [ctypes.c_ulong] * 4
    pr_set_pdeathsig = 1
    require(signal.SIGTERM not in signal.pthread_sigmask(signal.SIG_BLOCK, []))
    require(prctl(pr_set_pdeathsig, signal.SIGTERM, 0, 0, 0) == 0 and os.getppid() == pid)


def run(origin, workspace, node, launcher, binary, expires, *, one_poll=False):
    args = [origin, workspace, node, launcher, binary]
    require(re.fullmatch(r'https://[a-z0-9.-]+(?::[0-9]{1,5})?', origin) and
            re.fullmatch(r'orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79}', node) and
            all(re.fullmatch('[a-f0-9]{64}', s) for s in (workspace, launcher, binary)))
    lease = int(expires)
    require(now() < lease <= now()+30*86400000)
    script = here/'cloud-launch.py'
    require(hashlib.sha256(script.read_bytes()).hexdigest() == launcher)
    fetch = runpy.run_path(str(script))['fetch']
    root = private(private(Path.home().resolve(strict=True)/'.orch', True)/node, True)
    exe = root/('orch-node-'+binary)
    require(exe.lstat().st_size <= 24*1024*1024 and os.access(exe, os.X_OK) and
            hashlib.sha256(exe.read_bytes()).hexdigest() == binary)
    base = origin+'/w/'+workspace
    saved = json.loads(private(root/'node.json').read_bytes())
    require(saved.get('node_id') == node and saved.get('hub_url') == base and
            re.fullmatch(r'orch_node_[a-f0-9]{48}', saved['node_token']))
    identity = hashlib.sha256('\n'.join(args).encode()).hexdigest()

    def post(receipt=None, *, exited=None):
        poll = 'scheduled_poll' if one_poll else 'resident_poll'
        body = dict(action=poll if receipt is None else 'resident_ack',
                    node_id=node, token=saved['node_token'], identity=identity, lease=lease)
        if receipt is not None:
            body['receipt'] = receipt
        if exited is not None:
            body.update(action='resident_exit', nonce=exited)
        data = json.loads(fetch(base+'/v1/cloud-control', 2048, json.dumps(body).encode(), timeout=12))
        require(isinstance(data, dict))
        if receipt is None and exited is None:
            return data['frame']
        require(data.get('accepted') is True)

    delay = 1
    while now() < lease:
        try:
            frame = post()
            if frame is not None:
                require(isinstance(frame, dict) and frame.get('identity') == identity and
                        frame.get('action') == 'resume' and type(frame.get('expires')) is int and
                        now() < frame['expires'] <= min(lease-210000, now()+120000))
                result = relay['execute'](frame, args, post)
                if result == 0:
                    post(exited=frame['nonce'])
                if one_poll:
                    require(result == 0)
                    return
                delay = 1
                continue
            if one_poll:
                return
            delay = 1
            pause = 15
        except (OSError, http.client.HTTPException) as err:
            if one_poll:
                raise
            if isinstance(err, urllib.error.HTTPError):
                err.close()
                require(err.code in (408, 409, 429, 500, 502, 503, 504))
            require(not isinstance(getattr(err, 'reason', err), ssl.SSLCertVerificationError))
            print('Orch: edge unavailable; polling again without replay', file=sys.stderr, flush=True)
            pause, delay = delay, min(30, delay*2)
        time.sleep(max(0, min(pause, (lease-now())/1000)))


if __name__ == '__main__':
    os.umask(0o077)
    signal.signal(signal.SIGTERM, signal.default_int_handler)
    args = sys.argv[1:]
    one_poll = len(args) == 9 and args[8] == '--one-poll'
    guarded = (len(args) == 8 or one_poll) and args[6] == '--supervisor-pid'
    try:
        require(len(args) == 6 or guarded)
        if guarded:
            require(re.fullmatch('[1-9][0-9]{0,9}', args[7]))
            bind_supervisor(int(args[7]))
        run(*args[:6], one_poll=one_poll)
    except KeyboardInterrupt:
        if guarded:
            raise SystemExit('Orch: supervised edge interrupted') from None
    except (OSError, ValueError, TypeError, KeyError, ImportError, AttributeError) as error:
        raise SystemExit('Orch: edge unavailable ('+type(error).__name__+')') from None
