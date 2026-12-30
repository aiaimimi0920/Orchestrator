import {execFileSync} from 'node:child_process';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

const peer=fileURLToPath(new URL('./loom-smoke-otter-peer.py',import.meta.url));

function check(body) {
  const setup=String.raw`
import base64, importlib.util, io, json, os, ssl, sys
from contextlib import redirect_stdout
from pathlib import Path
from unittest.mock import Mock, call, patch

def offline(event, args):
    if event in ('socket.__new__', 'subprocess.Popen'):
        raise AssertionError(event)
sys.addaudithook(offline)
spec = importlib.util.spec_from_file_location('peer', sys.argv[1])
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
host, source, port = '192.168.5.1', '192.168.5.2', 18443
ssh = f'{host} 54543 {source} 22'
origin = f'https://{host}:{port}'
msg = dict(ca='REVS', publisher=base64.b64encode(bytes(32)).decode(), loomId='loom-' + '1'*64)
`;
  execFileSync(process.platform==='win32'?'python':'python3',['-I','-B','-c',setup+body,peer],
    {windowsHide:true,timeout:15000});
}

test('direct binds only to the two distinct canonical RFC1918 SSH endpoints',()=>check(String.raw`
for ip in ('10.0.0.1', '172.16.0.1', '172.31.255.254', '192.168.255.254'):
    for target in ('1024', '65535'):
        assert p.direct_endpoint(ip, target, f'{ip} 54321 {source} 22') == (source, int(target))

def reject(ip, target, connection):
    try:
        p.direct_endpoint(ip, target, connection)
    except ValueError:
        return
    raise AssertionError('invalid endpoint accepted')

for ip in ('127.0.0.1', '0.0.0.0', '100.64.0.1', '169.254.1.1', '172.15.0.1', '172.32.0.1',
           '192.0.2.1', '8.8.8.8', '::1', '::ffff:10.1.1.1', '10.1.1.01', 'localhost', '10.0.0.1/'):
    reject(ip, str(port), f'{ip} 55555 {source} 22')
    reject(host, str(port), f'{host} 55555 {ip} 22')
for target in ('', '0', '1023', '+1024', '01024', '1024 ', '65536', '1e4', '9'*300):
    reject(host, target, ssh)
for connection in ('', ssh+' extra', ssh.replace(source,host), ssh.replace(host,'10.1.2.3'),
                   ssh.replace('54543','0'), ssh.replace(' 22',' 65536')):
    reject(host, str(port), connection)
`));

test('direct pins both TLS GETs, matches advertised identity and requires an explicit LAN denial',()=>check(String.raw`
identity = dict(protocolVersion='loom.connection.v1', loomId=msg['loomId'], endpoint=origin, certificate=msg['ca'])
denied = b'{"error":{"code":"lan_request_rejected"}}'

def reply(status, body):
    result = io.BytesIO(body)
    result.status = status
    return result

def probe(deny=400, body=denied, pins=(b'DER', b'DER'), error=None, status=200, **changes):
    p.HTTPSConnection = Mock()
    client = p.HTTPSConnection.return_value
    client.connect.side_effect = error
    client.sock.getpeercert.side_effect = pins
    client.getresponse.side_effect = [reply(status, json.dumps(dict(identity, **changes)).encode()), reply(deny, body)]
    with patch.object(ssl.SSLContext, 'load_verify_locations') as trust:
        result = p.probe_direct(host, port, source, origin, msg)
        trust.assert_called_once_with(cadata=b'DER')
    for attempt in p.HTTPSConnection.call_args_list:
        context = attempt.kwargs['context']
        assert context.verify_mode == ssl.CERT_REQUIRED and context.check_hostname
        assert context.minimum_version == ssl.TLSVersion.TLSv1_3
        assert attempt == call(host, port, source_address=(source, 0), timeout=6, context=context)
    assert client.close.call_count == p.HTTPSConnection.call_count
    return result

for status, body in ((403, b''), (404, b''), (400, denied)):
    assert probe(status, body) is None
    assert p.HTTPSConnection.call_count == 2
    client = p.HTTPSConnection.return_value
    assert client.sock.getpeercert.call_args_list == [call(binary_form=True)]*2
    assert client.request.call_args_list == [call('GET', '/v1/otter/'+path, headers={'Connection':'close'})
                                             for path in ('identity', 'connections/lan')]
for status, body in ((200, denied), (302, b''), (401, b''), (400, b'{}'), (403, b'x'*16385)):
    assert probe(status, body) == 'LAN management route not denied'
for change in (dict(loomId='other'), dict(certificate='other'), dict(endpoint=origin+'/'),
               dict(protocolVersion='other'), dict(status=302)):
    assert probe(**change) == 'LAN identity rejected'
    assert p.HTTPSConnection.call_count == 1
for pins in ((b'other',), (b'DER',b'other')):
    assert probe(pins=pins) == 'LAN TLS verification failed'
    assert p.HTTPSConnection.return_value.request.call_count == len(pins)-1
assert probe(error=ssl.SSLCertVerificationError('private detail')) == 'LAN TLS verification failed'
assert probe(error=TimeoutError('private detail')) == 'LAN network unavailable'
assert p.probe_direct(host, port, source, origin, dict(msg, ca='!')) == 'LAN TLS certificate rejected'
`));

test('direct has no tunnel fallback, writes input only after both probes and cancels a waiting peer on failure',()=>check(String.raw`
os.environ.update(COMPUTERNAME='PEER', SSH_CONNECTION=ssh)
p.run, p.system, p.exe = Path('run'), Path('system'), Path('paired.exe')
p.profile, p.build = p.run/'profile', p.run/'projects/build'
ready = dict(executor='PEER', rustc='rustc.exe', exe='a'*64, mode='paired')
p.digest, p.load = Mock(return_value=ready['exe']), lambda _: ready.copy()

def exchange(*args, data=json.dumps(msg), error=None, busy=False):
    p.config, p.stop, p.outcome = Mock(), Mock(), Mock()
    p.config.exists.return_value = busy
    p.stop.exists.return_value = p.outcome.exists.return_value = False
    p.subprocess.run, p.probe_direct, p.save = Mock(), Mock(return_value=error), Mock()
    sys.stdin = io.StringIO(data)
    with redirect_stdout(io.StringIO()) as out:
        p.exchange(*args)
    return [json.loads(s) for s in out.getvalue().splitlines()]

preflight, ok = exchange(str(port), host)
assert ok is True and preflight.pop('directOrigin') == origin
assert isinstance(preflight.pop('now'), int) and preflight == ready
p.subprocess.run.assert_not_called()
p.probe_direct.assert_called_once_with(host, port, source, origin, msg)
p.save.assert_called_once_with(p.config, dict(msg, profile=str(p.profile), projects=str(p.build.parent),
                                            origin=origin, stop=str(p.stop)))
for ip, overrides, reason in (('10.0.0.1', {}, 'LAN address rejected'),
                              (host, dict(data=''), 'LAN bootstrap rejected'),
                              (host, dict(data=json.dumps(dict(msg, token='private'))), 'LAN bootstrap rejected'),
                              (host, dict(error='LAN network unavailable'), 'LAN network unavailable')):
    assert exchange(str(port), ip, **overrides)[-1] == {'failed': reason}
    p.subprocess.run.assert_not_called()
    p.save.assert_not_called()
    p.stop.touch.assert_called_once_with(exist_ok=False)
p.stop.exists.return_value = True
with patch.object(p.time, 'sleep', side_effect=AssertionError('receiver did not cancel')):
    try:
        p.wait(p.config, 300, p.stop)
    except SystemExit as exc:
        assert str(exc) == 'receiver bootstrap cancelled'
    else:
        raise AssertionError('cancelled receiver continued')
assert exchange(str(port), host, busy=True) == [{'failed':'LAN receiver not ready'}]
p.stop.touch.assert_not_called()
p.save.assert_not_called()
preflight, ok = exchange(port)
assert ok is True and 'directOrigin' not in preflight
assert p.save.call_args.args[1]['origin'] == f'https://127.0.0.1:{port}'
p.probe_direct.assert_not_called()
listener = p.subprocess.run.call_args.args[0][-1]
assert 'Get-NetTCPConnection -State Listen' in listener and '127.0.0.1' in listener and 'Count -ne 1' in listener
`));

test('desktop: enforce LAN, executable pair, public pinned identity, and isolated project before staging',()=>check(String.raw`
p.run, p.system, p.app, p.hook = Path('run'), Path('system'), Path('desktop/otter.exe'), Path('desktop/hook.dll')
p.profile, p.build = p.run/'profile', p.run/'projects/build'
p.config, p.stop, p.outcome = p.run/'input.json', p.run/'stop', p.run/'result.json'
p.save, p.local = Mock(), lambda f: f
cfg = dict(msg, origin=origin, publisher=base64.b64encode(b'a'*32).decode())
os.environ.update(COMPUTERNAME='PEER', SSH_CONNECTION=ssh, SystemRoot='C:/Windows', WINDIR='C:/Windows',
                  USERNAME='test', PATHEXT='.EXE', LOOM_MANIFEST_PATH='never', OTTER_JOINT_DISPOSABLE_PROJECT='never')

def reject(fn, *args):
    try:
        fn(*args)
    except ValueError:
        return
    raise AssertionError('unsafe desktop input accepted')

for url in ('https://127.0.0.1:8766','http://10.0.0.1:8766','https://192.168.0.1:65536',
            'https://172.32.0.1:8766','https://10.0.0.1:1023','https://10.0.0.1:8766/x'):
    reject(p.desktop_bootstrap, dict(cfg, origin=url))
for override in (dict(loomId='loom-invalid'),dict(publisher=msg['publisher']),dict(publisher='!')):
    reject(p.desktop_bootstrap, dict(cfg, **override))
p.save.assert_not_called()
env = p.desktop_bootstrap(cfg)
assert env['APPDATA'] == str(p.run) and env['OTTER_NATIVE_PROFILE_DIR'] == str(p.profile)
assert 'LOOM_MANIFEST_PATH' not in env and 'OTTER_JOINT_DISPOSABLE_PROJECT' not in env
path, doc = p.save.call_args.args
assert path == p.profile/'loom-remote.json' and set(doc)=={'schemaVersion','origin','certificatePem','loomId'}
assert 'deviceId' not in doc
p.load = lambda _: doc
assert p.saved_device(cfg) is None
doc['deviceId'] = 'device-'+'-'*36
reject(p.saved_device, cfg)
device = doc['deviceId'] = 'device-12345678-abcd-abcd-abcd-123456789012'
assert p.saved_device(cfg) == device
reject(p.saved_device, dict(cfg, ca='YmFk'))
reject(p.saved_device, dict(cfg, origin=origin+'0'))
record = dict(scope=dict(deviceId=device, origin=origin, loomId=cfg['loomId']), projects=str(p.build.parent),
              config=None, digest=None, folder='fixture')
with patch.object(Path, 'iterdir', return_value=[p.build]):
    p.load = lambda _: [record,'synthetic']
    p.check_grant(cfg, device)
    reject(p.check_grant, cfg, None)
    reject(p.check_grant, cfg, device+'1')
    for override in (dict(projects=str(p.build)),dict(config='herdr'),dict(digest='abc')):
        p.load = lambda _: [dict(record,**override),'synthetic']
        reject(p.check_grant, cfg, device)
ready = dict(executor='PEER', rustc='rustc.exe', exe='a'*64, dll='b'*64, mode='desktop')
p.load, p.digest, p.subprocess.run = lambda _: ready.copy(), Mock(return_value='a'*64), Mock()
with patch.object(Path, 'exists', return_value=False), redirect_stdout(io.StringIO()) as out:
    reject(p.exchange, port)
    p.exchange(str(port), host)
    assert json.loads(out.getvalue()) == {'failed': 'LAN receiver not ready'}
    reject(p.command, dict(op='desktop', phase='resume'), True)
    reject(p.command, dict(op='desktop', phase='grant'), False)
    reject(p.command, dict(op='desktop', phase='grant', path='anything'), True)
    reject(p.command, dict(op='stage', source=''), True)
`));

test('desktop: give only the initial folder selection ten minutes, stop immediately on cancellation',()=>check(String.raw`
p.build, p.stop = Path('projects/build'), Mock()
p.stop.exists.return_value=False
child, consent = Mock(), Mock()
child.poll.return_value=None
p.check_grant, p.digest = Mock(), Mock(return_value='saved')
consent.exists.side_effect=[False,True]
with redirect_stdout(io.StringIO()), patch.object(p.time,'monotonic',side_effect=[0,599]):
    assert p.tray_action('grant',child,dict(origin=origin),'id',None,consent)=='saved'
p.check_grant.assert_called_once()
for phase,elapsed,cancel in [('grant',600,False),('exit-granted',175,False),('grant',1,True)]:
    consent.exists.side_effect=None
    consent.exists.return_value=False
    p.stop.exists.return_value=cancel
    with redirect_stdout(io.StringIO()), patch.object(p.time,'monotonic',side_effect=[0,elapsed]), \
         patch.object(p.time,'sleep',side_effect=AssertionError('continued waiting')):
        try: p.tray_action(phase,child,dict(origin=origin),'id',None,consent)
        except ValueError as exc: assert str(exc)=='desktop action not confirmed'
        else: raise AssertionError('missing action was accepted')
`));

test('native-ui checks consent before signalling and requires a successful single-test footer',()=>check(String.raw`
p.run, p.stop = Path('run'), Mock()
p.stop.exists.return_value=False
child, consent = Mock(), Mock()
child.poll.return_value=None
consent.exists.return_value=True
p.digest=Mock(return_value='changed')
def reject(phase):
    try: p.tray_action(phase,child,{},'device','saved',consent,True)
    except ValueError: return
    raise AssertionError('invalid action accepted')
with patch.object(Path,'touch') as signal:
    reject('grant')
    reject('revoke')
    signal.assert_not_called()
child.poll.return_value=0
p.digest.return_value='saved'
for text in (b'', b'test result: ok. 0 passed; 0 failed;', b'test result: FAILED.'):
    child.communicate.return_value=(text,None)
    reject('exit-granted')
child.communicate.return_value=(b'test result: ok. 1 passed; 0 failed;',None)
assert p.tray_action('exit-granted',child,{},'device','saved',consent,True)=='saved'
child.poll.return_value=1
reject('exit-granted')
`));

test('desktop: simulate the seven prompts with no real process, network or consent file',()=>check(String.raw`
from types import SimpleNamespace
p.run, p.system, p.app, p.hook = Path('run'), Path('system'), Path('desktop/otter.exe'), Path('desktop/hook.dll')
p.profile, p.build = p.run/'profile', p.run/'projects/build'
p.config, p.stop, p.outcome = p.run/'input.json', p.run/'stop', p.run/'result.json'
consent = p.profile/'loom-compute.json'
remote = p.profile/'loom-remote.json'
device = 'device-12345678-abcd-abcd-abcd-123456789012'
cfg = dict(msg, origin=origin, publisher=base64.b64encode(b'a'*32).decode())
files = {p.config:cfg}
os.environ.pop('SSH_CONNECTION', None)
os.environ.update(COMPUTERNAME='PEER', SystemRoot='C:/Windows', WINDIR='C:/Windows',USERNAME='test', PATHEXT='.EXE')
p.prepare, p.no_existing_app, p.local = Mock(), Mock(), lambda path:path
p.load = lambda path: files[path]
p.digest = lambda path: {p.app:'a'*64,p.hook:'b'*64,consent:'c'*64}[path]
def save(path, value):
    assert path in (remote,p.outcome) and path not in files
    files[path] = value
p.save = save
children, events = [], []
def launch(args, **kwargs):
    assert args == [str(p.app)] and kwargs['cwd']==p.run and kwargs['env']['OTTER_ORCH_PACKAGE_KEY']==cfg['publisher']
    assert not children or children[-1].returncode==0
    files[remote]['deviceId']=device
    child=Mock(returncode=None)
    children.append(child)
    return child
p.subprocess.Popen=launch
def wait(path, *args):
    if path==p.config: return
    if path==p.stop:
        files[p.stop]=True
        return
    phase=path.name.removeprefix('prompt-')
    assert not p.command(dict(op='desktop',phase=phase),True)
    events.append(phase)
    def action():
        if phase=='grant':
            files[consent]=[dict(scope=dict(deviceId=device,origin=origin,loomId=cfg['loomId']),
                projects=str(p.build.parent),config=None,digest=None,folder='fixture'),'synthetic']
        elif phase=='revoke': files[consent]=None
        elif phase.startswith('exit-'):
            children[-1].returncode=0
            return 0
        return None
    child=children[-1]
    child.poll.reset_mock()
    child.poll.side_effect=lambda: action() if child.poll.call_count>1 else None
p.wait=wait
console=io.StringIO()
console.isatty=lambda:True
with patch.object(Path,'exists',lambda path:path in files), patch.object(Path,'touch',lambda path,**kw:files.setdefault(path,True)), \
     patch.object(Path,'stat',return_value=SimpleNamespace(st_size=4)), patch.object(Path,'read_bytes',lambda path:json.dumps(files[path]).encode()), \
     patch.object(Path,'iterdir',return_value=[p.build]),patch.object(p.time,'sleep',side_effect=AssertionError('unexpected delay')),redirect_stdout(console):
    p.desktop('a'*64,'b'*64,'rustc.exe')
    assert p.prompt('exit-final')
assert events==list(p.STEPS) and [c.returncode for c in children]==[0,0,0]
assert files[consent] is None and 'synthetic' not in console.getvalue()
assert files[p.outcome]==dict(ok=True, code=0, deviceId=device, persistedIdentity=True, localGrantRevoked=True)
`));
