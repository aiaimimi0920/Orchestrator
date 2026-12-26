"""Offline Linux launcher checks; only synthetic files in a disposable build root."""
import base64
import hashlib
import json
from pathlib import Path
import runpy
import sys
import tempfile
import time


stage = runpy.run_path(sys.argv[1])['stage_project']


def sha(data):
    return hashlib.sha256(data).hexdigest()


def project(parts, version=2):
    body = {'format': version, 'files': [['src/main.rs', list(map(sha, parts))]]}
    body['digest'] = sha(json.dumps(body, separators=(',', ':')).encode())
    return body


def reject(fn):
    try:
        fn()
    except (OSError, ValueError):
        return
    raise AssertionError('unexpectedly accepted invalid source')


def response(h, data):
    return {'blocks': [[h, base64.b64encode(data).decode('ascii')]]}


def check(root, version):
    build = root / 'projects/build'
    build.mkdir(parents=True)
    read_output = runpy.run_path(sys.argv[1])['read_output']
    target = 'orch-out-' + 'a' * 32
    profile = build / target / 'release'
    deps = profile / 'deps'
    deps.mkdir(parents=True)
    now = int(time.time()*1000)
    item = dict(name=target+'/release/demo', created_at_ms=now, updated_at_ms=now)
    binary = profile / 'demo'
    binary.write_bytes(b'ELF')
    (deps / 'demo-abc').hardlink_to(binary)
    assert read_output(root, item) == b'ELF'
    (build / 'external').hardlink_to(binary)
    reject(lambda: read_output(root, item))
    (profile.parent / 'debug').symlink_to(profile)
    (profile / 'other').write_bytes(b'other')
    reject(lambda: read_output(root, dict(item, name=target+'/debug/other')))
    reject(lambda: read_output(root, dict(item, name=target+'/release/../other')))
    reject(lambda: read_output(root, dict(item, name=target+'/release/other', updated_at_ms=0)))
    parts = [b'a' * ((262144 if version == 3 else 131072)-1) + b'\xe4', b'\xb8\xad']
    job, cache, calls = project(parts, version), {}, []

    def read(digest, hashes):
        assert digest == job['digest']
        calls.append(hashes[0])
        if len(calls) == 2:
            raise ConnectionResetError()
        return response(hashes[0], parts[0 if len(calls) == 1 else 1])

    reject(lambda: stage(root, job, read, cache))
    assert not list(build.glob('orch-src-*')) and list(cache.get('index', cache)) == [sha(parts[0])]
    assert stage(root, job, read, cache) == 'ready'
    assert calls == list(map(sha, [parts[0], parts[1], parts[1]]))
    dest = build / ('orch-src-' + job['digest']) / 'src/main.rs'
    assert dest.read_bytes() == b''.join(parts)
    assert stage(root, job, read, cache) == 'cached' and len(calls) == 3
    dest.write_bytes(b'tampered')
    reject(lambda: stage(root, job, read, cache))
    if version == 3:
        cache['spool'].seek(0)
        cache['spool'].write(b'x')
        dest.write_bytes(b''.join(parts))
        reject(lambda: stage(root, job, read, cache))
        cache['spool'].close()
    for data in [b'\xff', b'\0', b'changed']:
        bad = project([data if data != b'changed' else b'original'], version)
        reject(lambda: stage(root, bad, lambda _, hs: response(hs[0], data), {}))
        assert not (build / ('orch-src-' + bad['digest'])).exists()


for version in (2, 3):
    with tempfile.TemporaryDirectory() as folder:
        check(Path(folder), version)
print('PASS launcher resumed verified blocks, UTF-8 boundaries, digest mismatch, cache tampering')
