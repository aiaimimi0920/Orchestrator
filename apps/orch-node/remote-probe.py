"""One fixed Rust probe in a fresh Antigravity project. No paired HOME or node token."""
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import subprocess
import sys
import tempfile
import time
import urllib.request


SOURCE = b'fn main() {\n    println!("orch-cloud-probe:42");\n}\n'
ORIGIN = 'https://orch.yamiyu.com'
UUID = r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}'


def require(ok):
    if not ok:
        raise ValueError('rejected')


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        raise ValueError('redirect')


def post(workspace, data):
    # The vendor project proxy adds X-Orch-Remote. Never ask the VM for it.
    headers = {'Content-Type': 'application/json', 'User-Agent': 'Orchestrator-Remote-Probe/1.0'}
    # Optional vendor-generated placeholder, not a credential. Never inherit it in rustc.
    placeholder = os.environ.get('ORCH_REMOTE_PLACEHOLDER')
    if placeholder is not None:
        require(re.fullmatch(r'[!-~]{1,512}', placeholder))
        headers['X-Orch-Remote'] = placeholder
    req = urllib.request.Request(f'{ORIGIN}/w/{workspace}/v1/remote-probe',
                                 data=json.dumps(data).encode(), headers=headers)
    with urllib.request.build_opener(NoRedirect()).open(req, timeout=15) as res:
        require(res.status == 200 and res.geturl() == req.full_url and
                res.headers.get_content_type() == 'application/json')
        body = res.read(2049)
        require(len(body) <= 2048)
        value = json.loads(body)
        require(isinstance(value, dict))
        return value


def inspect_compiler(compiler):
    p = Path(compiler)
    require(p.is_absolute() and p.name == 'rustc' and str(p) == compiler and p.resolve(strict=True) == p)
    for parent in p.parents:
        info = parent.lstat()
        require(info.st_uid in (0, os.getuid()) and not info.st_mode & 0o022)
    info = p.lstat()
    require(stat.S_ISREG(info.st_mode) and info.st_uid in (0, os.getuid()) and not info.st_mode & 0o6022
            and os.access(p, os.X_OK) and info.st_size <= 256 << 20 and os.access('/usr/bin/cc', os.X_OK))
    with p.open('rb') as f:
        return hashlib.file_digest(f, 'sha256').hexdigest()


def build(compiler, expected, agent):
    require(re.fullmatch('ag-temp-'+UUID, agent))
    require(inspect_compiler(compiler) == expected)
    # Never compile in a checkout or inherit RUSTFLAGS, proxy or HOME.
    with tempfile.TemporaryDirectory(prefix='orch-probe-', dir='/tmp') as tmp:
        root = Path(tmp)
        require(root.resolve() == root and stat.S_IMODE(root.stat().st_mode) == 0o700)
        with (root/'main.rs').open('xb') as f:
            f.write(SOURCE.replace(b'probe:42', b'probe:42:'+agent.encode('ascii')))
        subprocess.run([compiler, 'main.rs', '-C', 'strip=symbols', '-o', 'probe'], cwd=tmp,
                       env={'PATH': '/usr/bin:/bin', 'HOME': tmp, 'TMPDIR': tmp, 'LANG': 'C.UTF-8'},
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                       check=True, timeout=60)
        out = root/'probe'
        info = out.lstat()
        require(stat.S_ISREG(info.st_mode) and info.st_uid == os.getuid() and info.st_nlink == 1
                and 64 <= info.st_size <= 768*1024)
        data = out.read_bytes()
        require(data.startswith(b'\x7fELF\x02\x01\x01') and data[18:20] == b'\x3e\0' and
                b'orch-cloud-probe:42:'+agent.encode('ascii') in data)
        return data


def run(args):
    require(sys.platform == 'linux' and os.uname().machine == 'x86_64' and sys.version_info >= (3, 11)
            and sys.flags.isolated and sys.flags.dont_write_bytecode)
    if len(args) == 2 and args[0] == '--check':
        print('Orch: candidate rustc SHA256', inspect_compiler(args[1]), 'no execution or network')
        return
    workspace, project, key, slot, compiler, expected = args
    require(re.fullmatch('[a-f0-9]{64}', workspace) and re.fullmatch(UUID, project) and
            re.fullmatch('[a-f0-9]{32}', key) and re.fullmatch('[1-9][0-9]{12}', slot) and
            re.fullmatch('[a-f0-9]{64}', expected))
    require(inspect_compiler(compiler) == expected)
    at = int(slot)
    plan = dict(project=project, id=key, slot=at, compiler=expected)
    require(at <= time.time_ns()//1000000 < at+780000)
    grant = post(workspace, dict(action='claim', **plan))
    require(grant.keys() == plan.keys() | {'agent', 'ticket'} and all(grant[k] == v for k, v in plan.items())
            and re.fullmatch('ag-temp-'+UUID, grant['agent']) and re.fullmatch('[A-Za-z0-9_-]{43}', grant['ticket']))
    require(at <= time.time_ns()//1000000 < at+810000)
    data = build(compiler, expected, grant['agent'])
    digest = hashlib.sha256(data).hexdigest()
    require(at <= time.time_ns()//1000000 < at+900000)
    receipt = post(workspace, dict(action='result', **grant, hash=digest, size=len(data),
                                   artifact=base64.b64encode(data).decode('ascii')))
    require(receipt.get('accepted') is True and receipt.get('hash') == digest)
    print('Orch: temporary probe returned', len(data), digest)


if __name__ == '__main__':
    os.umask(0o077)
    try:
        run(sys.argv[1:])
    except Exception as err:
        raise SystemExit('Orch: temporary probe stopped; do not replay; '+type(err).__name__) from None
