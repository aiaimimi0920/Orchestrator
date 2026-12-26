"""Foreground Linux launcher. No Hub, vendor or pairing credentials in arguments."""
import base64
import fcntl
import hashlib
import json
import os
import platform
import re
import secrets
import signal
import stat
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from urllib.parse import urlsplit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


client = urllib.request.build_opener(NoRedirect())
client.addheaders = [("User-Agent", "Orchestrator-Cloud-Launcher/1.0")]


def fetch(url, limit, body=None):
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"} if body else {})
    with client.open(req, timeout=30) as response:
        data = response.read(limit + 1)
        if response.status != 200 or len(data) > limit:
            raise SystemExit("Orch: invalid Hub response")
        return data


def install(origin, root, pin):
    path = root / ("orch-node-" + pin)
    if path.is_symlink():
        raise SystemExit("Orch: invalid executable path")
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == pin:
        return path
    data = fetch(origin + "/orch-node-" + pin, 24 * 1024 * 1024)
    if hashlib.sha256(data).hexdigest() != pin:
        raise SystemExit("Orch: executable checksum mismatch")
    with tempfile.NamedTemporaryFile(dir=root, delete=False) as temp:
        temp.write(data)
        os.fchmod(temp.fileno(), 0o700)
    os.replace(temp.name, path)
    return path


def claim(base, node_id):
    body = json.dumps({"action": "claim", "node_id": node_id, "secret": secrets.token_urlsafe(32)}).encode()
    deadline = time.monotonic() + 600
    pin = None
    while time.monotonic() < deadline:
        reply = json.loads(fetch(base + "/v1/cloud-joins", 1024, body))
        if not isinstance(reply, dict):
            break
        code = reply.get("pairing_code")
        if pin and isinstance(code, str) and re.fullmatch(r"orch_cloud_[a-f0-9]{48}", code):
            return code
        current = reply.get("pin")
        if not isinstance(current, str) or not re.fullmatch("[0-9]{8}", current) or (pin and current != pin):
            break
        if not pin:
            pin = current
            print("Orch device code:", pin, flush=True)
        time.sleep(3)
    raise SystemExit("Orch: device confirmation expired or invalid")


def recover(base, node_id, attempt, state):
    # Never hand the old credential to the replacement. Only this process knows
    # the new random token; the owner must independently confirm its device code.
    token = 'orch_node_' + secrets.token_hex(24)
    body = json.dumps(dict(action='restore', node_id=node_id, attempt=attempt, token=token)).encode()
    deadline = time.monotonic() + 600
    pin = None
    while time.monotonic() < deadline:
        reply = json.loads(fetch(base + '/v1/cloud-control', 1024, body))
        if pin and reply == {'restored': True}:
            with tempfile.NamedTemporaryFile(dir=state.parent, mode='w', encoding='utf-8') as temp:
                json.dump(dict(hub_url=base, node_id=node_id, node_token=token), temp)
                temp.flush()
                os.fsync(temp.fileno())
                os.link(temp.name, state)  # fail closed if another owner appeared
            return
        current = reply.get('pin') if isinstance(reply, dict) else None
        if not isinstance(current, str) or not re.fullmatch('[0-9]{8}', current) or (pin and current != pin):
            break
        if not pin:
            pin = current
            print('Orch recovery code:', pin, flush=True)
        time.sleep(3)
    raise SystemExit('Orch: recovery confirmation expired or invalid')


def read_output(root, job):
    name = job['name']
    if not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}', name):
        raise ValueError('invalid output name')
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in ('projects', 'build'):
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        raw = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
    finally:
        os.close(fd)
    with os.fdopen(raw, 'rb') as f:
        info = os.fstat(raw)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                or not 0 < info.st_size <= 16*1024*1024
                or not job['created_at_ms']-5000 <= info.st_mtime_ns//1000000 <= job['updated_at_ms']+5000):
            raise ValueError('unsafe or stale output')
        data = f.read(info.st_size+1)
        if len(data) != info.st_size or info.st_ctime_ns != os.fstat(raw).st_ctime_ns:
            raise ValueError('output changed')
        return data


def upload(root, job, post):
    try:
        data = read_output(root, job)
    except (OSError, ValueError):
        post('failure', task=job['task'])
        return
    digest = hashlib.sha256(data).hexdigest()
    if job.get('hash') and digest != job['hash']:
        post('failure', task=job['task'])
        return
    chunk = 384*1024
    for off in range(job['next']*chunk, len(data), chunk):
        post('part', task=job['task'], size=len(data), hash=digest, idx=off//chunk,
             data=base64.b64encode(data[off:off+chunk]).decode('ascii'))


def supervise(base, node_id, root, args, payload, env, lock, standby_seconds):
    def start(argv, config):
        child = subprocess.Popen(argv, stdin=subprocess.PIPE, cwd=root, env=env, pass_fds=(lock,))
        child.stdin.write(config)
        child.stdin.close()
        return child

    def post(action, **fields):
        body = json.dumps(dict(fields, action=action, node_id=node_id, token=token)).encode()
        return json.loads(fetch(base+'/v1/cloud-control', 4096, body))

    state = root / 'node.json'
    child = start(args, payload)
    idle_until = 0
    token = None
    try:
        while child or time.monotonic() < idle_until:
            if child and child.poll() is not None:
                if not token or child.returncode == 0:
                    raise SystemExit(child.returncode)
                print('Orch: node stopped; awaiting explicit wake', file=sys.stderr, flush=True)
                child = None
                idle_until = time.monotonic()+standby_seconds
            if not token:
                if not state.exists():
                    time.sleep(1)
                    continue
                with os.fdopen(os.open(state, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), 'rb') as f:
                    meta = os.fstat(f.fileno())
                    if not stat.S_ISREG(meta.st_mode) or meta.st_uid != os.getuid() or meta.st_size > 16384:
                        raise SystemExit('Orch: invalid device state')
                    saved = json.loads(f.read(16385))
                if saved.get('node_id') != node_id or saved.get('hub_url') != base:
                    raise SystemExit('Orch: device identity changed')
                token = saved['node_token']
            try:
                reply = post('poll', mode='active' if child else 'standby')
                if reply.get('intent') == 'sleep' and child:
                    child.send_signal(signal.SIGINT)  # orch-node drains active work before exit
                    if child.wait() != 0:
                        raise SystemExit('Orch: drain failed')
                    child = None
                    idle_until = time.monotonic()+standby_seconds
                    continue
                if reply.get('intent') == 'wake' and not child:
                    resume = args[:-2] if args[-2:] == ['--pair-code', '-'] else args
                    child = start(resume, payload.split(b'\n', 1)[0]+b'\n')
                    continue
                if reply.get('output'):
                    upload(root, reply['output'], post)
            except urllib.error.HTTPError as err:
                if err.code in (401, 403):
                    raise SystemExit('Orch: device authorization required') from None
                print('Orch: control HTTP', err.code, file=sys.stderr, flush=True)
            except OSError:
                print('Orch: control connection interrupted', file=sys.stderr, flush=True)
            time.sleep(8)
    except KeyboardInterrupt:
        pass
    finally:
        if child and child.poll() is None:
            child.send_signal(signal.SIGINT)
            child.wait()


def launch(base, node_id, pin, mode=None, attempt=None):
    if mode not in (None, '--managed') or (attempt is not None and (mode != '--managed' or not re.fullmatch(
            '[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}', attempt))):
        raise SystemExit('Orch: invalid launcher mode or recovery request')
    parts = urlsplit(base)
    origin = f"{parts.scheme}://{parts.netloc}"
    local = re.fullmatch(r"http://(?:localhost|127\.0\.0\.1):[0-9]{1,5}", origin)
    device = re.fullmatch(r"orch-cloud-(codex_cloud|antigravity_remote|muse_vm)-[a-f0-9]{32}-([a-zA-Z0-9_][a-zA-Z0-9_.-]{0,79})", node_id)
    if (not device or not re.fullmatch("[a-f0-9]{64}", pin) or not re.fullmatch("/w/[a-f0-9]{64}", parts.path)
            or base != origin + parts.path or not (local or re.fullmatch(r"https://[a-zA-Z0-9.-]+(?::[0-9]{1,5})?", origin))):
        raise SystemExit("Orch: invalid enrollment address")
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise SystemExit("Orch: Linux x86_64 required")
    provider, env = device.groups()
    if provider == "antigravity_remote" and env.lower() == "outside-of-project":
        raise SystemExit("Orch: select an Antigravity project")
    print(f"Orch: {provider} / {env} -> {origin}", flush=True)
    os.umask(0o077)
    home = Path.home().resolve(strict=True)
    root = home / ".orch" / node_id
    for folder in [root.parent, root, root / "projects", root / "projects/build", root / "scratch"]:
        folder.mkdir(mode=0o700, exist_ok=True)
        info = folder.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise SystemExit("Orch: unsafe directory")
    state = root / "node.json"
    if state.is_symlink():
        raise SystemExit("Orch: invalid device state")
    lock = os.open(root, os.O_DIRECTORY | os.O_RDONLY)
    fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
    os.set_inheritable(lock, True)
    binary = install(origin, root, pin)
    args = [str(binary), "--hub", base, "--node-id", node_id, "--projects-root", str(root / "projects"),
            "--scratch-dir", str(root / "scratch"), "--state-file", str(state)]
    # Preserve the provider's HTTPS route without exposing proxy credentials to jobs.
    proxy = urllib.request.getproxies().get("https") if not local else None
    if proxy and urllib.request.proxy_bypass(parts.netloc):
        proxy = None
    network = {"proxy": proxy, "ca_file": os.environ.get("SSL_CERT_FILE") if not local else None}
    payload = json.dumps(network).encode() + b"\n"
    if len(payload) > 3072:
        raise SystemExit("Orch: oversized network configuration")
    args[1:1] = ["--cloud-network", "-"]
    if attempt is not None and not state.exists():
        recover(base, node_id, attempt, state)
    elif not state.exists():
        payload += (claim(base, node_id) + "\n").encode()
        args.extend(["--pair-code", "-"])
    env_vars = {k: os.environ[k] for k in ('HOME','PATH','LANG','LC_ALL','RUSTUP_HOME','CARGO_HOME') if k in os.environ}
    if mode == '--managed':
        standby = {'codex_cloud': 1800, 'antigravity_remote': 3600, 'muse_vm': 900}
        return supervise(base, node_id, root, args, payload, env_vars, lock, standby[provider])
    read, write = os.pipe()
    if os.write(write, payload) != len(payload):
        raise SystemExit("Orch: incomplete configuration pipe")
    os.close(write)
    if read != 0:
        os.dup2(read, 0)
        os.close(read)
    os.set_inheritable(0, True)
    # Do not inherit ambient provider API credentials or ORCH_NODE_TOKEN.
    os.chdir(root)
    os.execve(binary, args, env_vars)


if __name__ == "__main__":
    try:
        launch(*sys.argv[1:])
    except urllib.error.HTTPError as err:
        raise SystemExit(f"Orch: HTTP {err.code}; check Hub and enrollment expiry") from None
    except OSError as err:
        raise SystemExit(f"Orch: startup failed ({type(err).__name__}, errno={err.errno}); check network and device permissions") from None
    except (ValueError, TypeError) as err:
        raise SystemExit(f"Orch: startup failed ({type(err).__name__}); check network and device permissions") from None
