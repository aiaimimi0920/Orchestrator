"""Linux process-level edge tests. No network, vendor account or real credentials."""
import hashlib
import json
import os
from pathlib import Path
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import time
import unittest

SOURCE = Path(__file__).resolve().parents[1]
NODE = 'orch-cloud-antigravity_remote-' + 'a' * 32 + '-fixture'
ORIGIN = 'https://hub.invalid'
WORKSPACE = 'b' * 64

# Signal the parent only once the real poll or ACK is reached.
LAUNCH = '''
import json, os, time
def fetch(url, limit, data, timeout):
    req = json.loads(data)
    if os.environ['CASE'] == 'active' and req['action'] == 'resident_poll':
        return json.dumps({'frame': {'identity': req['identity'], 'action': 'resume',
                                     'expires': int(time.time()*1000)+30000}})
    print(req['action'], flush=True)
    if os.environ['CASE'] == 'unavailable':
        raise OSError('fixture')
    if os.environ['CASE'] != 'expiry':
        os.write(int(os.environ['READY']), b'1')
    return json.dumps(dict(frame=None, accepted=True))
'''
RESIDENT = '''
import json, os, sys, time
try:
    os.write(0, json.dumps(dict(json.loads(sys.stdin.readline()), ok=True)).encode()+bytes([10]))
    time.sleep(8)
except KeyboardInterrupt:
    print('drained', flush=True)
'''


def supervisor(args):
    read, write = os.pipe()
    os.set_inheritable(write, True)
    parent = os.getpid()
    if not os.fork():
        os.close(read)
        os.environ['READY'] = str(write)
        signal.alarm(9)
        os.execv(sys.executable, [sys.executable, '-I', '-B', *args, '--supervisor-pid', str(parent)])
    os.close(write)
    if os.read(read, 1) != b'1':
        raise RuntimeError('agent did not report readiness')
    os.close(read)
    # Deliberately exit without stopping the agent. Its stdout/stderr remain
    # open to the outer test until both agent and any active child have quit.


@unittest.skipUnless(sys.platform == 'linux', 'Linux only')
class Supervision(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        home = Path(tmp.name)
        self.env = dict(os.environ, HOME=str(home), CASE='idle')
        for script in ('cloud-edge.py', 'cloud-relay.py'):
            shutil.copyfile(SOURCE/script, home/script)
        (home/'cloud-launch.py').write_bytes(LAUNCH.encode())
        (home/'cloud-resident.py').write_bytes(RESIDENT.encode())
        root = home/'.orch'/NODE
        root.mkdir(parents=True)
        for d in (root.parent, root):
            d.chmod(0o2700)
        state = root/'node.json'
        state.write_text(json.dumps(dict(hub_url=ORIGIN+'/w/'+WORKSPACE, node_id=NODE,
                                         node_token='orch_node_'+'c'*48)))
        state.chmod(0o600)
        binary = hashlib.sha256(b'fixture').hexdigest()
        exe = root/('orch-node-'+binary)
        exe.write_bytes(b'fixture')
        exe.chmod(0o700)
        self.args = [str(home/'cloud-edge.py'), ORIGIN, WORKSPACE, NODE,
                     hashlib.sha256(LAUNCH.encode()).hexdigest(), binary, str(int(time.time()*1000)+600000)]

    def test_parent_exit(self):
        for case, lines in [('idle', ['resident_poll']), ('active', ['resident_ack', 'drained'])]:
            with self.subTest(case=case):
                result = subprocess.run([sys.executable, '-I', '-B', __file__, 'supervisor', *self.args],
                                        env=dict(self.env, CASE=case), timeout=5, capture_output=True, text=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.splitlines(), lines, result.stderr)
                self.assertEqual(result.stderr.strip(), 'Orch: supervised edge interrupted')

    def test_wrong_parent_rejected_before_poll(self):
        for pid in ('1', '0', 'invalid', str(os.getpid()+1)):
            r = subprocess.run([sys.executable, '-I', '-B', *self.args, '--supervisor-pid', pid],
                               env=self.env, timeout=3, capture_output=True, text=True)
            self.assertNotEqual(r.returncode, 0)
            self.assertEqual(r.stdout, '')
            self.assertIn('invalid relay configuration', r.stderr)

    def test_scheduled_once_requires_supervision_and_never_retries(self):
        for case, guarded, ok in [('expiry', False, False), ('expiry', True, True), ('unavailable', True, False)]:
            flags = ['--supervisor-pid', str(os.getpid())] if guarded else []
            r = subprocess.run([sys.executable, '-I', '-B', *self.args, *flags, '--one-poll'],
                               env=dict(self.env, CASE=case), timeout=3, capture_output=True, text=True)
            self.assertEqual(r.returncode == 0, ok, r.stderr)
            self.assertEqual(r.stdout.splitlines(), ['scheduled_poll'] if guarded else [])

    def test_normal_expiry(self):
        for extra in ([], ['--supervisor-pid', str(os.getpid())]):
            self.args[-1] = str(int(time.time()*1000)+2000)
            r = subprocess.run([sys.executable, '-I', '-B', *self.args, *extra],
                               env=dict(self.env, CASE='expiry'), timeout=5, capture_output=True, text=True)
            self.assertEqual(r.returncode, 0, r.stderr)
            self.assertEqual(r.stdout.splitlines(), ['resident_poll'])
            self.assertGreaterEqual(int(time.time()*1000), int(self.args[-1]))

    def test_private_modes(self):
        d = Path(self.env['HOME'])/'.orch'
        link = d.parent/'link'
        link.symlink_to(d)
        for script in ('cloud-relay.py', 'cloud-resident.py'):
            private = runpy.run_path(str(SOURCE/script))['private']
            for mode in (0o700, 0o2700):
                d.chmod(mode)
                self.assertEqual(d.stat().st_mode & 0o7777, mode)
                private(d, True)
            with self.assertRaises(SystemExit):
                private(link, True)
            for mode in (0o750, 0o2701, 0o2770):
                d.chmod(mode)
                with self.assertRaises(SystemExit):
                    private(d, True)


if __name__ == '__main__':
    if sys.argv[1:2] == ['supervisor']:
        supervisor(sys.argv[2:])
    else:
        unittest.main()
