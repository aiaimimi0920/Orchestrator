"""Executed by the operator only inside the selected provider's isolated Linux session."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import re
import shutil
import signal
import stat
import subprocess
import tempfile
import time
import zipfile

cfg = json.loads(base64.b64decode('__ORCH_INPUT__', validate=True))
spec = cfg['spec']
started = time.monotonic()
root = Path(tempfile.mkdtemp(prefix='orch-' + spec['id'] + '-'))
work = root / 'source'
work.mkdir()
# Standalone Remote Agents exposes the home folder in its Workspace viewer.
# Export only the probe results there, never the private log or a checkout.
export = root
if 'probe' in cfg and spec['provider'] == 'antigravity_remote':
    export = Path.home() / ('orch-probe-' + spec['id'])
    export.mkdir(mode=0o700, exist_ok=False)
lines = []
archive = b''
stage = 'toolchain'
code = 1
version = 'unknown'


def limit(path):
    try:
        return int(Path(path).read_text().strip()) // 1048576
    except (OSError, ValueError):
        return None


def check(ok):
    if not ok:
        raise ValueError('precondition failed')


def git(*args):
    return subprocess.check_output(['git', '--no-replace-objects', *args], stderr=subprocess.DEVNULL, timeout=30)


def source():
    if 'probe' in cfg:
        check(hashlib.sha256(cfg['probe'].encode()).hexdigest() == spec['commit'])
        (work / 'src').mkdir()
        (work / 'src/main.rs').write_text(cfg['probe'], encoding='utf-8')
        (work / 'Cargo.toml').write_text('[package]\nname="orch-probe"\nversion="0.1.0"\nedition="2021"\n[profile.release]\nstrip=true\n', encoding='utf-8')
        return
    repo = spec['project']
    origin = git('remote', 'get-url', 'origin').decode().strip().removesuffix('.git')
    check(origin in ('https://github.com/' + repo, 'git@github.com:' + repo))
    check(git('rev-parse', 'HEAD').decode().strip() == spec['commit'])
    # Only committed regular blobs. No .git, filters, untracked files, links or submodules.
    tree = git('ls-tree', '-rz', spec['commit']).split(b'\0')
    with subprocess.Popen(['git', '--no-replace-objects', 'cat-file', '--batch'], stdin=subprocess.PIPE,
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as cat:
        for entry in tree:
            if not entry:
                continue
            meta, name = entry.split(b'\t', 1)
            mode, kind, oid = meta.split()
            rel = Path(name.decode())
            check(kind == b'blob' and mode in (b'100644', b'100755') and not rel.is_absolute() and '..' not in rel.parts)
            check(not any(x.lower() in {'.git', '.ssh', '.aws', 'target', 'node_modules', 'credentials', 'id_rsa', 'id_ed25519', '.npmrc', '.netrc'}
                          or x.lower().startswith('.env') or x.lower().endswith(('.pem', '.key', '.p12', '.sqlite', '.sqlite3', '.db')) for x in rel.parts))
            cat.stdin.write(oid + b'\n')
            cat.stdin.flush()
            found, kind, size = cat.stdout.readline().split()
            check(found == oid and kind == b'blob' and int(size) <= 67108864)
            data = cat.stdout.read(int(size))
            check(len(data) == int(size) and cat.stdout.read(1) == b'\n')
            dest = work / rel
            dest.parent.mkdir(exist_ok=True, parents=True)
            dest.write_bytes(data)
            dest.chmod(int(mode, 8) & 0o777)
        cat.stdin.close()
        check(cat.wait(timeout=10) == 0)
    check((work / cfg['script']).is_file() and (work / 'Cargo.lock').is_file())


def run(*cmd):
    left = spec['timeout_secs'] - (time.monotonic() - started)
    check(left > 0)
    env = {k: os.environ[k] for k in ('PATH', 'RUSTUP_HOME', 'LANG') if k in os.environ}
    env.update(HOME=str(root), RUSTUP_HOME=os.environ.get('RUSTUP_HOME', str(Path.home() / '.rustup')),
               CARGO_HOME=str(root / 'cargo'), CARGO_TARGET_DIR=str(work / 'target'))
    with (root / 'private.log').open('ab') as log:
        child = subprocess.Popen(cmd, cwd=work, env=env, start_new_session=True, stdout=log, stderr=log, stdin=subprocess.DEVNULL)
        try:
            status = child.wait(timeout=left)
        except subprocess.TimeoutExpired:
            os.killpg(child.pid, signal.SIGKILL)
            child.wait()
            raise
    if status:
        raise subprocess.CalledProcessError(status, cmd)


try:
    if 'probe' in cfg:
        for tool in ('rustc', 'cargo'):
            if shutil.which(tool) is None:
                lines.append(tool + ' lookup failed')
        check(not lines)
    info = subprocess.check_output(['rustc', '-vV'], cwd=work, text=True, timeout=10, stderr=subprocess.DEVNULL)
    version = re.search(r'^release: ([\w.-]+)$', info, re.M)[1]
    check(platform.system() == 'Linux' and platform.machine() == 'x86_64' and 'host: ' + spec['target'] in info.splitlines())
    stage = 'source'
    source()
    lines.append('source ok')
    stage = 'build'
    if 'probe' in cfg:
        run('cargo', 'build', '--offline', '--release')
        lines.append('build ok')
        stage = 'test'
        run('cargo', 'test', '--offline', '--locked', '--release')
        output = work / 'target/release/orch-probe'
        run(str(output))
        lines.append('test ok')
    else:
        run('bash', '--noprofile', '--norc', './' + cfg['script'])
        output = work / cfg['output']
        lines.append('build ok')
    stage = 'output'
    check(output.resolve(strict=True) == output and stat.S_ISREG(output.stat().st_mode) and output.stat().st_size <= 1048458)
    data = output.read_bytes()
    check(data.startswith(b'\x7fELF\x02\x01\x01') and data[18:20] == b'\x3e\0')
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, 'w') as z:
        entry = zipfile.ZipInfo('result.bin')
        entry.external_attr = 0o100600 << 16
        z.writestr(entry, data)
    archive = buf.getvalue()
    with (export / 'build.zip').open('xb') as package:
        package.write(archive)
    code = 0
except (OSError, ValueError, subprocess.SubprocessError, TypeError) as exc:
    archive = b''
    lines.append(stage + ' failed')
    if isinstance(exc, subprocess.CalledProcessError):
        code = exc.returncode
        if (root / 'private.log').is_file():
            with (root / 'private.log').open('rb') as log:
                lines.extend('rustc ' + e.decode() for e in re.findall(rb'error\[(E\d{4})\]', log.read(65536))[:32])

manifest = dict(spec=spec, exit_code=code, elapsed_ms=int((time.monotonic()-started)*1000), toolchain=version,
                filename='build.zip', size=len(archive), sha256=hashlib.sha256(archive).hexdigest() if archive else '')
hw = dict(os=platform.system(), arch=platform.machine(), toolchain=version,
          cpu=len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else None,
          memory_mib=limit('/sys/fs/cgroup/memory.max'), disk_mib=shutil.disk_usage(root).free // 1048576)
receipt = dict(manifest=manifest, platform=hw, lines=lines, zip_base64=base64.b64encode(archive).decode())
with (export / 'receipt.json').open('x', encoding='utf-8') as record:
    json.dump(receipt, record)
print(export / 'receipt.json', json.dumps(manifest), hw, lines)
raise SystemExit(code)
