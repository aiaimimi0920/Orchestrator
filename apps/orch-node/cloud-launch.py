"""Foreground Linux launcher. No Hub, vendor or pairing credentials in arguments."""
import base64
import codecs
import fcntl
import hashlib
import http.client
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
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import urlsplit


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


client = urllib.request.build_opener(NoRedirect())
client.addheaders = [("User-Agent", "Orchestrator-Cloud-Launcher/1.0")]


def fetch(url, limit, body=None, timeout=30):
    req = urllib.request.Request(url, data=body, headers={"Content-Type": "application/json"} if body else {})
    with client.open(req, timeout=timeout) as response:
        data = response.read(limit + 1)
        if response.status != 200 or len(data) > limit:
            raise SystemExit("Orch: invalid Hub response")
        if response.length:
            raise http.client.IncompleteRead(data, response.length)
        return data


def install(origin, root, pin, cached_only=False):
    path = root / ("orch-node-" + pin)
    if path.is_symlink():
        raise SystemExit("Orch: invalid executable path")
    if path.is_file() and hashlib.sha256(path.read_bytes()).hexdigest() == pin:
        return path
    if cached_only:
        raise SystemExit('Orch: cached executable required')
    data = fetch(origin + "/orch-node-" + pin, 24 * 1024 * 1024, timeout=90)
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
        reply = json.loads(fetch(base + "/v1/cloud-joins", 1024, body, timeout=min(60, max(1, deadline - time.monotonic()))))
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
        reply = json.loads(fetch(base + '/v1/cloud-control', 1024, body, timeout=min(60, max(1, deadline - time.monotonic()))))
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


def open_build(root):
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for part in ('projects', 'build'):
            child = os.open(part, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
            os.close(fd)
            fd = child
        return fd
    except OSError:
        os.close(fd)
        raise


def check_cache(parent, name, tree):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        if os.fstat(fd).st_uid != os.getuid() or set(os.listdir(fd)) != set(tree):
            raise ValueError('cache changed')
        for part, expected in tree.items():
            if isinstance(expected, dict):
                check_cache(fd, part, expected)
                continue
            raw = os.open(part, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
            with os.fdopen(raw, 'rb') as f:
                info = os.fstat(raw)
                if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.getuid()
                        or any(f.read(len(block)) != block for block in expected()) or f.read(1)):
                    raise ValueError('cache changed')
    finally:
        os.close(fd)


def reset_cache(cache):
    if 'spool' in cache:
        cache['spool'].close()
    cache.clear()


def pull_blocks(files, digest, read, cache, root, stream):
    limit, chunk = (2**30, 262144) if stream else (134217728, 131072)
    hashes = [h for _, parts in files for h in parts]
    if (not hashes or len(hashes) > (4608 if stream else 1536)
            or any(not isinstance(parts, list) or len(parts) > limit//chunk for _, parts in files)
            or not all(re.fullmatch('[0-9a-f]{64}', h) for h in hashes)):
        raise ValueError('invalid block manifest')
    needed = dict.fromkeys(hashes)
    if stream and cache.get('digest') != digest:
        reset_cache(cache)
        cache.update(spool=tempfile.TemporaryFile(dir=root), digest=digest, index={})
    index = cache['index'] if stream else cache
    for h in list(index):
        if h not in needed:
            del index[h]
    missing = [h for h in needed if h not in index]
    length = lambda h: index[h][1] if stream else len(index[h])
    size = sum(map(length, index))
    while missing:
        batch = read(digest, missing[:128])['blocks']
        if not isinstance(batch, list) or not 1 <= len(batch) <= min(128, len(missing)):
            raise ValueError('invalid block count')
        for h, encoded in batch:
            data = base64.b64decode(encoded, validate=True)
            size += len(data)
            if (h != missing.pop(0) or not 1 <= len(data) <= chunk or size > limit or
                    hashlib.sha256(data).hexdigest() != h):
                raise ValueError('invalid source block')
            if stream:
                offset = cache['spool'].seek(0, os.SEEK_END)
                cache['spool'].write(data)
                index[h] = (offset, len(data))
            else:
                index[h] = data
    if sum(map(length, hashes)) > limit or any(
            length(h) != chunk for _, parts in files for h in parts[:-1]):
        raise ValueError('invalid source size')
    return sum(map(length, hashes))


def source_parts(encoded, cache, version):
    decoder = codecs.getincrementaldecoder('utf-8')()
    for h in encoded if version != 1 else [encoded]:
        if version == 3:
            offset, size = cache['index'][h]
            cache['spool'].seek(offset)
            data = cache['spool'].read(size)
            if hashlib.sha256(data).hexdigest() != h:
                raise ValueError('cache changed')
        else:
            data = cache[h] if version == 2 else base64.b64decode(h, validate=True)
        if '\0' in decoder.decode(data):
            raise ValueError('invalid source')
        yield data
    decoder.decode(b'', final=True)


def stage_project(root, project, read=None, cache=None):
    files, digest = project['files'], project['digest']
    version = project.get('format', 1)
    if type(version) is not int or version not in (1, 2, 3):
        raise ValueError('invalid format')
    chunked = version != 1
    manifest = {'format': version, 'files': files} if chunked else files
    if (not isinstance(files, list) or not 1 <= len(files) <= (512 if chunked else 64) or
            hashlib.sha256(json.dumps(manifest, separators=(',', ':')).encode('ascii')).hexdigest() != digest):
        raise ValueError('invalid manifest')
    tree, entries, total, previous = {}, {}, 0, ''
    if cache is not None and version != 3 and 'spool' in cache:
        reset_cache(cache)
    for path, encoded in files:
        if (len(path) > 180 or path <= previous or not re.fullmatch(
                r'(?:[a-zA-Z0-9_-]+/){0,8}(?:Cargo\.(?:toml|lock)|[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:rs|c|cpp|h|hpp))', path)):
            raise ValueError('invalid path')
        previous = path
        if not chunked:
            total += len(base64.b64decode(encoded, validate=True))
            if total > 262144:
                raise ValueError('invalid source')
        parts, branch = path.split('/'), tree
        for part in parts[:-1]:
            if part in ('target', 'node_modules'):
                raise ValueError('excluded directory')
            branch = branch.setdefault(part, {})
        branch[parts[-1]] = entries[path] = lambda items=encoded: source_parts(items, cache, version)
    if chunked:
        total = pull_blocks(files, digest, read, cache, root, version == 3)
    fd = open_build(root)
    try:
        name = 'orch-src-' + digest
        snapshots = [p for p in os.listdir(fd) if p.startswith('orch-src-')]
        if name in snapshots:
            check_cache(fd, name, tree)
            return 'cached'
        if not total or len(snapshots) >= 16:
            raise ValueError('snapshot limit')
        with tempfile.TemporaryDirectory(dir=f'/proc/self/fd/{fd}') as tmp:
            for path, data in entries.items():
                dest = Path(tmp) / path
                dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
                with dest.open('xb') as f:
                    f.writelines(data())
            os.rename(tmp, name, dst_dir_fd=fd)
        return 'ready'
    finally:
        os.close(fd)


@contextmanager
def child_dir(parent, name):
    fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try:
        yield fd
    finally:
        os.close(fd)


def cargo_link(parent, leaf, info):
    # Verify the second link within this profile; never follow a pathname
    # supplied by a depfile, or read file contents from the intermediate tree.
    if info.st_nlink != 2:
        return False
    try:
        with child_dir(parent, 'deps') as deps, os.scandir(deps) as entries:
            for i, entry in enumerate(entries):
                if i >= 8192:
                    break
                if entry.inode() == info.st_ino and os.path.samestat(entry.stat(follow_symlinks=False), info):
                    return True
    except FileNotFoundError:
        pass  # Cargo 1.100 may omit deps/ entirely.
    with child_dir(parent, 'build') as build, child_dir(build, leaf) as package, os.scandir(package) as entries:
        for i, entry in enumerate(entries):
            if i >= 8192:
                break
            if not re.fullmatch('[a-f0-9]{16}', entry.name):
                continue
            try:
                with child_dir(package, entry.name) as unit, child_dir(unit, 'out') as out:
                    sibling = os.stat(leaf.replace('-', '_'), dir_fd=out, follow_symlinks=False)
                    if os.path.samestat(sibling, info):
                        return True
            except FileNotFoundError:
                continue  # Another unit of the same package.
    return False


def read_output(root, job):
    name = job['name']
    cargo = re.fullmatch(r'orch-out-[a-f0-9]{32}/(?:debug|release)/[A-Za-z0-9_][A-Za-z0-9_-]{0,63}', name)
    if not cargo and not re.fullmatch(r'[A-Za-z0-9_][A-Za-z0-9_.-]{0,95}', name):
        raise ValueError('invalid output name')
    fd = open_build(root)
    try:
        *parents, leaf = name.split('/')
        for parent in parents:
            child = os.open(parent, os.O_RDONLY | os.O_NOFOLLOW | os.O_DIRECTORY, dir_fd=fd)
            os.close(fd)
            fd = child
        raw = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
        with os.fdopen(raw, 'rb') as f:
            info = os.fstat(raw)
            if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid()
                    or not 0 < info.st_size <= 16*1024*1024
                    or not job['created_at_ms']-5000 <= info.st_mtime_ns//1000000 <= job['updated_at_ms']+5000
                    or (info.st_nlink != 1 and not (cargo and cargo_link(fd, leaf, info)))):
                raise ValueError('unsafe or stale output')
            data = f.read(info.st_size+1)
            if len(data) != info.st_size or info.st_ctime_ns != os.fstat(raw).st_ctime_ns:
                raise ValueError('output changed')
            return data
    finally:
        os.close(fd)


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


def supervise(base, node_id, root, args, payload, env, lock, standby_seconds, started=None):
    def start(argv, config):
        child = subprocess.Popen(argv, stdin=subprocess.PIPE, cwd=root, env=env, pass_fds=(lock,))
        child.stdin.write(config)
        child.stdin.close()
        return child

    class InterruptedTransfer(Exception):
        pass

    def post(action, **fields):
        body = json.dumps(dict(fields, action=action, node_id=node_id, token=token)).encode()
        limit = 400*1024 if action in ('poll', 'project_read') else 4096
        try:
            result = json.loads(fetch(base+'/v1/cloud-control', limit, body))
        except urllib.error.HTTPError as err:
            err.close()
            if err.code in (401, 403):
                raise SystemExit('Orch: device authorization required') from None
            raise InterruptedTransfer(err.code) from None
        except (OSError, http.client.HTTPException, UnicodeDecodeError, json.JSONDecodeError):
            raise InterruptedTransfer(None) from None
        if action == 'poll' and (not isinstance(result, dict) or 'intent' not in result or
                                 result['intent'] not in (None, 'sleep', 'wake')):
            raise InterruptedTransfer(None)
        return result

    def read(digest, hashes):
        return post('project_read', session=session, digest=digest, hashes=hashes)

    state = root / 'node.json'
    child = start(args, payload)
    idle_until = 0
    token = None
    session, retry, lost = secrets.token_hex(16), 1, False
    cache = {}
    try:
        if started:
            started(hashlib.sha256(session.encode()).hexdigest())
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
                polling = True
                reply = post('poll', mode='active' if child else 'standby', session=session, sync=2, extended=True, stream=True)
                polling = False
                if not child and time.monotonic() >= idle_until:
                    break
                if lost:
                    print('Orch: control connection restored', file=sys.stderr, flush=True)
                    lost = False
                if reply.get('intent') == 'sleep' and child:
                    child.send_signal(signal.SIGINT)  # orch-node drains active work before exit
                    if child.wait() != 0:
                        raise SystemExit('Orch: drain failed')
                    child = None
                    if started and reply.get('release') is True:
                        return
                    idle_until = time.monotonic()+standby_seconds
                    continue
                if reply.get('intent') == 'wake' and not child:
                    resume = args[:-2] if args[-2:] == ['--pair-code', '-'] else args
                    child = start(resume, payload.split(b'\n', 1)[0]+b'\n')
                    continue
                if child and reply.get('project'):
                    project = reply['project']
                    try:
                        result = stage_project(root, project, read, cache)
                    except (OSError, ValueError, KeyError, TypeError):
                        result = 'failed'
                    post('project_ack', session=session, digest=project['digest'], result=result)
                    if 'spool' in cache:
                        reset_cache(cache)
                if reply.get('output'):
                    upload(root, reply['output'], post)
                retry = 1
            except InterruptedTransfer as err:
                # Poll for the Hub cursor, never blindly resend a write.
                code = err.args[0]
                if polling:
                    lost = True
                print('Orch:', 'control' if polling else 'transfer',
                      f'HTTP {code}' if code else 'connection interrupted', file=sys.stderr, flush=True)
                retry = 30 if code == 429 else 8 if code and code < 500 else min(8, retry*2)
            pause = 8 if retry == 1 else retry
            time.sleep(pause if child else min(pause, max(0, idle_until-time.monotonic())))
    except KeyboardInterrupt:
        pass
    finally:
        reset_cache(cache)
        if child and child.poll() is None:
            child.send_signal(signal.SIGINT)
            child.wait()


def launch(base, node_id, pin, mode=None, attempt=None, *, resident=None):
    if resident and (mode != '--managed' or attempt is not None):
        raise SystemExit('Orch: resident requires an existing managed node')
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
    print('Orch stage: verifying node', flush=True)
    binary = install(origin, root, pin, cached_only=bool(resident))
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
    if resident:
        if not state.is_file():
            raise SystemExit('Orch: enrolled device required')
    elif attempt is not None and not state.exists():
        print('Orch stage: requesting recovery', flush=True)
        recover(base, node_id, attempt, state)
    elif not state.exists():
        print('Orch stage: requesting device code', flush=True)
        payload += (claim(base, node_id) + "\n").encode()
        args.extend(["--pair-code", "-"])
    env_vars = {k: os.environ[k] for k in ('HOME','PATH','LANG','LC_ALL','RUSTUP_HOME','CARGO_HOME') if k in os.environ}
    print('Orch stage: starting node', flush=True)
    if mode == '--managed':
        standby = {'codex_cloud': 1800, 'antigravity_remote': 3600, 'muse_vm': 900}
        return supervise(base, node_id, root, args, payload, env_vars, lock, standby[provider], resident)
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
