"""Disposable Windows peer for the pinned proof. Never execute the build here.

Run receive or desktop as the ordinary interactive owner. The SSH pipe carries
public bootstrap data, fixture progress, source and hashes, never Device credentials.
"""
import base64
import ctypes
import hashlib
from http.client import HTTPException, HTTPSConnection
from ipaddress import IPv4Address, IPv4Network
import json
import os
from pathlib import Path
import re
import ssl
import stat
import subprocess
import sys
import time


def require(condition):
    if not condition:
        raise ValueError('invalid fixture')


def local(path):
    require(path.is_absolute() and path.drive.upper() == 'C:' and path.resolve(strict=True) == path)
    for item in [path, *path.parents]:
        require(not item.lstat().st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)
    return path


def digest(file):
    h = hashlib.sha256()
    with local(file).open('rb') as f:
        for block in iter(lambda: f.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def save(path, value):
    tmp = path.with_suffix('.new')
    with tmp.open('x', encoding='utf-8') as out:
        json.dump(value, out)
    tmp.rename(path)  # On Windows, fail if the destination already exists.


def load(path):
    require(local(path).stat().st_size <= 65536)
    return json.loads(path.read_text(encoding='utf-8'))


def wait(path, seconds, cancel=None):
    end = time.monotonic() + seconds
    while not path.exists():
        if cancel is not None and cancel.exists():
            raise SystemExit('receiver bootstrap cancelled')
        require(time.monotonic() < end)
        time.sleep(.2)


def prepare(expected, compiler, mode, **extra):
    require(not ctypes.windll.shell32.IsUserAnAdmin())
    rustc = local(Path(compiler))
    require(rustc.name == 'rustc.exe' and re.fullmatch('[0-9a-f]{64}', expected))
    require(digest(app if mode == 'desktop' else exe) == expected)
    run.mkdir()
    local(run)
    profile.mkdir()
    build.mkdir(parents=True)
    save(run / 'ready.json', {'executor': os.environ['COMPUTERNAME'], 'rustc': str(rustc),
                              'exe': expected, 'mode': mode, **extra})


def isolated(publisher):
    env = {k: os.environ[k] for k in ('SystemRoot', 'WINDIR', 'COMPUTERNAME', 'USERNAME', 'PATHEXT')}
    env.update({k: str(run) for k in ('HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP')})
    return dict(env, PATH=str(system), OTTER_NATIVE_PROFILE_DIR=str(profile), OTTER_ORCH_PACKAGE_KEY=publisher)


def receive(expected, compiler, mode):
    require(mode in ('paired', 'ephemeral'))
    prepare(expected, compiler, mode)
    result = {'ok': False, 'error': 'receiver bootstrap failed'}
    try:
        wait(config, 300, stop)
        cfg = load(config)
        env = dict(isolated(cfg['publisher']), OTTER_COMPUTE_JOINT_INPUT=str(config))
        if mode == 'ephemeral':
            env['OTTER_JOINT_DISPOSABLE_PROJECT'] = str(build)
        require(not stop.exists() and digest(exe) == expected)
        child = subprocess.run([str(exe), '--exact', f'loom_compute::tests::paired::joint_{mode}_loom',
                                '--ignored', '--test-threads=1', '--nocapture'],
                               cwd=run, env=env, stdin=subprocess.DEVNULL, capture_output=True,
                               creationflags=subprocess.CREATE_NO_WINDOW, timeout=645)
        ok = child.returncode == 0 and b'test result: ok. 1 passed; 0 failed;' in child.stdout
        if ok and mode == 'paired':
            result = persisted_result(cfg, local(run / 'device.txt').read_text(encoding='ascii'))
        else:
            result = {'ok': ok, 'code': child.returncode}
        if not ok:
            reason = re.search(rb'(?m)^Error: "([A-Za-z ]{1,80})"\r?$', child.stderr)
            result['error'] = reason[1].decode('ascii') if reason else 'native receiver failed'
    finally:
        save(outcome, result)


# Fixed handshakes; the product mode always requires the interactive owner.
STEPS = ('grant', 'exit-granted', 'resume', 'revoke', 'exit-revoked', 'recheck', 'exit-final')


def prompt(phase):
    index = STEPS.index(phase)
    require(not index or (run / ('done-' + STEPS[index - 1])).exists())
    require(index + 1 == len(STEPS) or not (run / ('prompt-' + STEPS[index + 1])).exists())
    marker = run / ('prompt-' + phase)
    if not marker.exists():
        marker.touch(exist_ok=False)
    return (run / ('done-' + phase)).exists()


def saved_device(cfg):
    # Never read device-identity.json, copy a key or create a registration on behalf of the app.
    doc = load(profile / 'loom-remote.json')
    require(doc['loomId'] == cfg['loomId'] and doc['origin'] == cfg['origin'] and doc['schemaVersion'] == 1
            and ssl.PEM_cert_to_DER_cert(doc['certificatePem']) == base64.b64decode(cfg['ca'], validate=True))
    device = doc.get('deviceId')
    require(device is None or (isinstance(device, str) and re.fullmatch(
        'device-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}', device)))
    return device


def check_grant(cfg, device):
    # Only the packaged app may write or validate the DPAPI consent. Check the chosen directory
    # locally before staging anything, without returning even a path or protected proof over SSH.
    require(device)
    record, proof = load(profile / 'loom-compute.json')
    require(isinstance(proof, str) and proof and isinstance(record['folder'], str) and record['folder']
            and record['scope'] == dict(origin=cfg['origin'], loomId=cfg['loomId'], deviceId=device)
            and Path(record['projects']) == local(build).parent and record['config'] is None
            and record['digest'] is None and list(build.parent.iterdir()) == [build])


def no_existing_app():
    rows = subprocess.run([str(system / 'tasklist.exe'), '/FI', 'IMAGENAME eq otter.exe', '/FO', 'CSV', '/NH'],
                          check=True, capture_output=True, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
    require(rows.stdout and b'otter.exe' not in rows.stdout.lower())


def desktop_bootstrap(cfg):
    url = cfg['origin']
    match = re.fullmatch(r'https://([0-9.]+):([1-9][0-9]{3,4})', url)
    require(match and 1024 <= int(match[2]) <= 65535)
    private_ip(match[1])
    require(re.fullmatch('loom-[0-9a-f]{64}', cfg['loomId']))
    key = base64.b64decode(cfg['publisher'], validate=True)
    require(len(key) == 32 and any(key) and base64.b64encode(key).decode('ascii') == cfg['publisher'])
    der = base64.b64decode(cfg['ca'], validate=True)
    require(0 < len(der) <= 6144)
    save(profile / 'loom-remote.json', dict(schemaVersion=1, origin=url, loomId=cfg['loomId'],
                                            certificatePem=ssl.DER_cert_to_PEM_cert(der)))
    return dict(isolated(cfg['publisher']), OTTER_ENABLE_LOOM_OTTER='0')


def revoked(consent):
    return local(consent).stat().st_size == 4 and consent.read_bytes() == b'null'


def persisted_result(cfg, device):
    require(device and saved_device(cfg) == device and revoked(profile / 'loom-compute.json'))
    require(local(profile / 'device-identity.json').stat().st_size > 0)
    return dict(ok=True, code=0, deviceId=device, persistedIdentity=True, localGrantRevoked=True)


def tray_action(phase, child, cfg, device, saved, consent, automated=False):
    require(child.poll() is None or (automated and phase.startswith('exit-')))
    if automated:
        if phase == 'grant':
            require(not consent.exists())
        if phase == 'revoke':
            require(digest(consent) == saved)
        if phase in ('grant', 'revoke'):
            (run / ('ui-' + phase)).touch(exist_ok=False)
    elif phase == 'grant':
        require(not consent.exists())
        print('托盘 → Loom · Orch 计算 → 允许安装签名组件并编译、测试项目…',
              '请在 10 分钟内仅选择以下父目录（不是 build），核对 ' + cfg['origin'] + ' 后点「授权此 Loom」。不要授权 Herdr。',
              str(build.parent), sep='\n', flush=True)
    elif phase == 'revoke':
        require(digest(consent) == saved)
        print('回传校验通过。请在托盘 → Loom · Orch 计算 → 撤销计算权限，暂勿退出。', flush=True)
    else:
        print('请从测试版托盘点「退出」，不要选断开。' +
              ('这是最后一次退出。' if phase == 'exit-final' else '请等待自动重启。'), flush=True)
    deadline = time.monotonic() + (30 if automated else 600 if phase == 'grant' else 175)
    while not stop.exists() and time.monotonic() < deadline:
        code = child.poll()
        if phase.startswith('exit-'):
            if code is not None:
                require(code == 0)
                if automated:
                    out, _ = child.communicate(timeout=3)
                    require(b'test result: ok. 1 passed; 0 failed;' in out)
                require(digest(consent) == saved if phase == 'exit-granted' else revoked(consent))
                return saved
        else:
            require(code is None)
            try:
                if phase == 'grant' and consent.exists():
                    check_grant(cfg, device)
                    return digest(consent)
                if phase == 'revoke' and revoked(consent):
                    return None
            except (FileNotFoundError, PermissionError):
                pass  # Retry only the short rename window while the app publishes consent.
        time.sleep(.3)
    raise ValueError('desktop action not confirmed')


def desktop(expected, dll, compiler):
    automated = dll is None
    require(not os.environ.get('SSH_CONNECTION'))
    if automated:
        prepare(expected, compiler, 'native-ui')
    else:
        require(sys.stdout.isatty() and digest(hook) == dll)
        no_existing_app()
        prepare(expected, compiler, 'desktop', dll=dll)
    result = {'ok': False, 'error': 'desktop acceptance incomplete'}
    child = None
    try:
        if not automated:
            print('等待 PC1 验证直连。请保留此窗口，按提示操作托盘。', flush=True)
        wait(config, 300, stop)
        cfg = load(config)
        env = desktop_bootstrap(cfg)
        consent = profile / 'loom-compute.json'

        def launch(stage='initial'):
            if automated:
                require(not stop.exists() and digest(exe) == expected)
                name = 'desktop::application::loom_connection::compute::joint::joint_desktop_loom'
                return subprocess.Popen([str(exe), '--exact', name, '--ignored', '--test-threads=1'], cwd=run,
                                        env=dict(env, OTTER_JOINT_UI_PHASE=stage), stdin=subprocess.DEVNULL,
                                        stdout=subprocess.PIPE, stderr=subprocess.STDOUT,
                                        creationflags=subprocess.CREATE_NO_WINDOW)
            no_existing_app()
            require(digest(app) == expected and digest(hook) == dll and not stop.exists())
            print('启动隔离 Otter，等待连接，请勿手动重连。', flush=True)
            return subprocess.Popen([str(app)], cwd=run, env=env, stdin=subprocess.DEVNULL,
                                    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        child = launch()
        device = saved = None
        for phase in STEPS:
            marker = run / ('prompt-' + phase)
            if automated and phase not in ('resume', 'recheck'):
                end = time.monotonic() + 300
                while not marker.exists() and not stop.exists():
                    require(child.poll() is None or marker.exists())
                    require(time.monotonic() < end)
                    time.sleep(.2)
            wait(marker, 360, stop)
            current = saved_device(cfg)
            require(current and (device is None or device == current) and not stop.exists())
            device = current
            if phase in ('resume', 'recheck'):
                require(child.returncode == 0)
                if phase == 'resume':
                    require(digest(consent) == saved)
                    check_grant(cfg, device)
                else:
                    require(revoked(consent))
                child = launch(phase)
            else:
                saved = tray_action(phase, child, cfg, device, saved, consent, automated)
                print('请稍候，PC1 正在复核状态。', flush=True)
            (run / ('done-' + phase)).touch(exist_ok=False)
        wait(stop, 90)
        require(child.returncode == 0)
        result = persisted_result(cfg, device)
    finally:
        save(outcome, result)
        if not result['ok']:
            if automated and child is not None:
                stop.touch(exist_ok=True)
                out = b'' if child.stdout.closed else child.communicate(timeout=35)[0]
                # Retain only the failed source location, not assertion inputs.
                loc = re.search(rb'panicked at [^\r\n]*?([a-zA-Z0-9_]+\.rs:\d+:\d+)', out)
                if loc:
                    with (run / 'failure.txt').open('xb') as diagnostic:
                        diagnostic.write(loc[1])
        if not result['ok'] and not automated:
            print('验收中止。如测试版仍在运行，请从托盘退出。', flush=True)
            # Publish failure before waiting. Keep the instructions visible while
            # the owner closes this app; don't kill the tray or touch its grant.
            if child is not None:
                try:
                    child.wait(timeout=180)
                except subprocess.TimeoutExpired:
                    print('测试版尚未退出。', flush=True)


def command(msg, tray=False):
    op = msg['op']
    if op == 'stop':
        stop.touch(exist_ok=True)
        wait(outcome, 30)
        return load(outcome)
    if outcome.exists():
        return {'failed': load(outcome).get('error', 'receiver exited early')}
    if op == 'desktop':
        require(tray and set(msg) == {'op', 'phase'})
        return prompt(msg['phase'])
    if op == 'device':
        if tray:
            try:
                return saved_device(load(config))
            except (FileNotFoundError, PermissionError):
                return None  # Registration polls only until the real app publishes its device ID.
        file = run / 'device.txt'
        return local(file).read_text(encoding='ascii') if file.exists() else None
    if op == 'verify':
        sha = msg['digest']
        require(re.fullmatch('[0-9a-f]{64}', sha))
        cache = profile / 'orch-compute'
        wait(cache / 'installed.json', 10)
        installed = load(cache / 'installed.json')
        for key in ('floor', 'good'):
            require(installed[key]['version'] == '1.0.0' and installed[key]['sha256'] == sha)
        file = cache / (sha + '.exe')
        require(digest(file) == sha)
        return file.stat().st_size
    if op == 'evaluator':
        require(not tray and load(run / 'ready.json')['mode'] == 'paired')
        require(re.fullmatch('[a-f0-9]{64}', msg['key']) and re.fullmatch('sha256:[a-f0-9]{64}', msg['image']))
        expected = {'engine.py', 'task.mjs', 'wire.mjs', 'calibrate.py'} | {
            'evaluator/' + f + '.py' for f in ('__init__', 'guest', 'judge', 'sandbox', 'verify')}
        require(set(msg['files']) == expected)
        (local(build) / 'evaluator').mkdir()
        for name, data in msg['files'].items():
            with (build / name).open('xb') as f:
                f.write(base64.b64decode(data, validate=True))
        path = run / 'evaluator.json'
        save(path, dict(key=msg['key'], profiles={'standard': msg['image']},
                        python=str(local(system / 'wsl.exe')), wslDistro='ForgeNode'))
        with (build / 'compute.path').open('x', encoding='utf-8') as f:
            f.write(str(path))
        return str(local(root / 'node.exe'))
    if op == 'stage':
        if tray:
            require((run / 'done-resume').exists() and not (run / 'prompt-revoke').exists())
            cfg = load(config)
            check_grant(cfg, saved_device(cfg))
        require(len(msg['source']) <= 4096)
        with (local(build) / 'proof.rs').open('xb') as f:
            f.write(msg['source'].encode('ascii'))
        return digest(build / 'proof.rs')
    require(op == 'inspect')
    file = build / 'proof.obj'
    return {'sha256': digest(file), 'size': file.stat().st_size} if file.exists() else None


def private_ip(value):
    ip = IPv4Address(value)
    require(str(ip) == value and any(ip in IPv4Network(block) for block in
                                    ('10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16')))


def direct_endpoint(host, port, connection):
    client, client_port, server, server_port = connection.split(' ')
    require(client == host and server != host)
    private_ip(host)
    private_ip(server)
    for value in (port, client_port, server_port):
        require(re.fullmatch('[1-9][0-9]{0,4}', value) and int(value) <= 65535)
    require(int(port) >= 1024)
    return server, int(port)


def lan_get(host, port, source, context, der, path):
    # No proxies, redirects, credentials or shared cookie jar. Pin both connections
    # before sending even the public GET, in addition to normal IP and chain checks.
    conn = HTTPSConnection(host, port, source_address=(source, 0), timeout=6, context=context)
    try:
        conn.connect()
        if conn.sock.getpeercert(binary_form=True) != der:
            raise ssl.SSLError('unexpected peer certificate')
        conn.request('GET', path, headers={'Connection': 'close'})
        with conn.getresponse() as response:
            body = response.read(16385)
            require(len(body) <= 16384)
            return response.status, body
    finally:
        conn.close()


def probe_direct(host, port, source, origin, msg):
    failure = 'LAN TLS certificate rejected'
    try:
        der = base64.b64decode(msg['ca'], validate=True)
        require(0 < len(der) <= 6144 and base64.b64encode(der).decode('ascii') == msg['ca'])
        context = ssl.SSLContext(ssl.PROTOCOL_TLS_CLIENT)
        context.minimum_version = ssl.TLSVersion.TLSv1_3
        context.load_verify_locations(cadata=der)
        failure = 'LAN identity rejected'
        status, body = lan_get(host, port, source, context, der, '/v1/otter/identity')
        require(status == 200)
        info = json.loads(body)
        require(isinstance(info, dict) and info.get('protocolVersion') == 'loom.connection.v1'
                and isinstance(msg['loomId'], str) and msg['loomId'].startswith('loom-')
                and info.get('loomId') == msg['loomId'] and info.get('endpoint') == origin
                and info.get('certificate') == msg['ca'])
        failure = 'LAN management route not denied'
        status, body = lan_get(host, port, source, context, der, '/v1/otter/connections/lan')
        # Loom lan_http.rs maps its LAN route allowlist rejection to this exact response.
        require(status in (403, 404) or (status == 400 and body == b'{"error":{"code":"lan_request_rejected"}}'))
    except ssl.SSLError:
        return 'LAN TLS verification failed'
    except OSError:
        return 'LAN network unavailable'
    except (HTTPException, ValueError, TypeError, RecursionError):
        return failure


def exchange(port, host=None):
    if host is None:
        require(1024 <= port < 65536)
        check = f'$a=@(Get-NetTCPConnection -State Listen -LocalPort {port} -ErrorAction Stop);' \
                'if ($a.Count -ne 1 -or $a[0].LocalAddress -cne "127.0.0.1") {exit 1}'
        subprocess.run([str(system / 'WindowsPowerShell/v1.0/powershell.exe'), '-NoProfile', '-NonInteractive',
                        '-Command', check], check=True, capture_output=True, timeout=15)
        origin = f'https://127.0.0.1:{port}'
    try:
        ready = load(run / 'ready.json')
        require(not config.exists() and not outcome.exists() and not stop.exists())
        require(isinstance(ready, dict) and ready.get('mode') in ('desktop', 'native-ui', 'paired', 'ephemeral'))
        product = ready['mode'] == 'desktop'
        tray = product or ready['mode'] == 'native-ui'
        require(set(ready) == {'executor', 'rustc', 'exe', 'mode'} | ({'dll'} if product else set()))
        require(not tray or host is not None)
        require(not product or digest(hook) == ready['dll'])
        require(ready['executor'] == os.environ['COMPUTERNAME'] and ready['exe'] == digest(app if product else exe))
    except (OSError, ValueError, RecursionError):
        if host is None:
            raise
        print(json.dumps({'failed': 'LAN receiver not ready'}), flush=True)
        return
    started = False
    try:
        if host is not None:
            try:
                source, port = direct_endpoint(host, port, os.environ.get('SSH_CONNECTION', ''))
            except ValueError:
                print(json.dumps({'failed': 'LAN address rejected'}), flush=True)
                return
            origin = f'https://{host}:{port}'
            ready['directOrigin'] = origin
        print(json.dumps(dict(ready, now=int(time.time() * 1000))), flush=True)
        try:
            msg = json.loads(sys.stdin.readline(8192))
            require(isinstance(msg, dict) and set(msg) == {'ca', 'publisher', 'loomId'}
                    and len(base64.b64decode(msg['publisher'], validate=True)) == 32)
        except (ValueError, TypeError, RecursionError):
            if host is None:
                raise
            print(json.dumps({'failed': 'LAN bootstrap rejected'}), flush=True)
            return
        if host is not None:
            error = probe_direct(host, port, source, origin, msg)
            if error:
                print(json.dumps({'failed': error}), flush=True)
                return
        save(config, dict(msg, profile=str(profile), projects=str(build.parent), origin=origin, stop=str(stop)))
        started = True
        print('true', flush=True)
        while line := sys.stdin.readline(262144):
            msg = json.loads(line)
            print(json.dumps(command(msg, tray)), flush=True)
            if msg['op'] == 'stop':
                return
    finally:
        # Cancel this verified waiting receiver on preflight failure or SSH EOF.
        # Do not stop a different exchange that won the input.json race.
        if not stop.exists() and (started or not config.exists()):
            stop.touch(exist_ok=False)


if __name__ == '__main__':
    root = local(Path(__file__)).parent
    require(root.parent == Path('C:/Users/Public/nas_home/AI/GameEditor/linshi'))
    require(re.fullmatch('orch-pair-[0-9a-f]{32}', root.name))
    require(re.fullmatch('[0-9a-f]{32}', sys.argv[2]))
    system = Path(os.environ['SystemRoot']) / 'System32'
    run = root / ('run-' + sys.argv[2])
    exe, profile, build = root / 'paired.exe', run / 'profile', run / 'projects/build'
    app, hook = root / 'desktop/otter.exe', root / 'desktop/otter_live_hover_hook.dll'
    config, stop, outcome = run / 'input.json', run / 'stop', run / 'result.json'
    if sys.argv[1] == 'receive':
        receive(*sys.argv[3:])
    elif sys.argv[1] == 'desktop':
        desktop(*sys.argv[3:])
    elif sys.argv[1] == 'native-ui':
        require(len(sys.argv) == 5)
        desktop(sys.argv[3], None, sys.argv[4])
    elif sys.argv[1] == 'direct':
        require(len(sys.argv) == 5)
        exchange(sys.argv[3], sys.argv[4])
    else:
        require(sys.argv[1] == 'exchange')
        exchange(int(sys.argv[3]))
