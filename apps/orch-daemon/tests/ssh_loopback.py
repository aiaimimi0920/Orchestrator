"""Opt-in native integration test: Python + Paramiko, OpenSSH, WSL Ubuntu on Windows."""
import json
import logging
import os
from pathlib import Path
import secrets
import shlex
import socket
import subprocess
import tempfile
import threading
import time
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener

import paramiko

ROOT = Path(__file__).resolve().parents[3]
RUNNER = (ROOT / 'apps/orch-daemon/src/ssh/runner.py').read_text(encoding='utf-8')
WIN = os.name == 'nt'
DAEMON = ROOT / 'target/debug' / ('orch-daemon.exe' if WIN else 'orch-daemon')
LINUX = ['wsl.exe', '-d', 'Ubuntu', '--exec'] if WIN else []
SCRATCH = 'C:/Users/Public/nas_home/AI/GameEditor/linshi' if WIN else None
MARKER = 'compile-ok ; $(echo literal)'
BUILD = ['python3', '-c', 'import sys; compile("x=42", "example.py", "exec"); print(sys.argv[1])', MARKER]
MISSING = ['orch-test-no-such-binary']


class Server(paramiko.ServerInterface):
    def __init__(self, client):
        self.client = client
        self.ready = threading.Event()

    def get_allowed_auths(self, username):
        return 'publickey'

    def check_auth_publickey(self, username, key):
        if username == 'builder' and key == self.client:
            return paramiko.AUTH_SUCCESSFUL
        return paramiko.AUTH_FAILED

    def check_channel_request(self, kind, chanid):
        return paramiko.OPEN_SUCCEEDED if kind == 'session' else paramiko.OPEN_FAILED_ADMINISTRATIVELY_PROHIBITED

    def check_channel_exec_request(self, channel, command):
        if shlex.split(command.decode()) != ['python3', '-I', '-c', RUNNER]:
            return False
        self.ready.set()
        return True


def serve(listener, host_key, client, directory):
    while True:
        try:
            connection, _ = listener.accept()
        except OSError:
            return
        try:
            with paramiko.Transport(connection) as transport:
                server = Server(client)
                transport.add_server_key(host_key)
                transport.start_server(server=server)
                channel = transport.accept(10)
                if not channel or not server.ready.wait(5):
                    continue
                channel.settimeout(6)
                line = channel.makefile('rb').readline(8192)
                req = json.loads(line)
                assert req['directory'] == directory and req.get('argv') in (None, BUILD, MISSING)
                # Never interpret a client-supplied shell command. Keep stdin open through exit.
                with subprocess.Popen([*LINUX, 'python3', '-I', '-c', RUNNER], stdin=subprocess.PIPE,
                                      stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
                    proc.stdin.write(line)
                    proc.stdin.flush()
                    try:
                        code = proc.wait(timeout=10)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        raise
                    channel.sendall(proc.stdout.read())
                    channel.send_exit_status(code)
                    channel.shutdown_write()
                    channel.close()
        except (EOFError, OSError, paramiko.SSHException):
            # The negative host-key test intentionally disconnects before auth.
            continue


def check(temp, listener):
    key = temp / 'id_test'
    known = temp / 'known_hosts'
    config = temp / 'targets.json'
    project = temp / 'project'
    project.mkdir()
    directory = '/mnt/c/' + project.as_posix()[3:] if WIN else str(project)
    subprocess.run(['ssh-keygen', '-q', '-t', 'ed25519', '-N', '', '-f', str(key)], check=True)
    client = paramiko.Ed25519Key.from_private_key_file(str(key))
    host_key = paramiko.ECDSAKey.generate()
    listener.bind(('127.0.0.1', 0))
    listener.listen(4)
    port = listener.getsockname()[1]
    threading.Thread(target=serve, args=(listener, host_key, client, directory), daemon=True).start()
    config.write_text(json.dumps([dict(host='127.0.0.1', user='builder', port=port,
                                      identity_file=str(key), known_hosts=str(known),
                                      project='demo', directory=directory)]), encoding='utf-8')
    env = dict(os.environ, ORCH_ADMIN_TOKEN=secrets.token_hex(32), ORCH_MASTER_SECRET=secrets.token_hex(32),
               ORCH_SSH_TARGETS=str(config))
    opener = build_opener(ProxyHandler({}))

    def api(path, body=None, expected=200, auth=True, method=None):
        headers = {'Content-Type': 'application/json'}
        if auth:
            headers['Authorization'] = 'Bearer ' + env['ORCH_ADMIN_TOKEN']
        request = Request(url + '/v1/' + path, json.dumps(body).encode() if body is not None else None,
                          headers, method=method)
        try:
            response = opener.open(request, timeout=18)
        except HTTPError as error:
            response = error
        with response:
            assert response.status == expected, (path, response.status, response.read()[:300])
            return json.load(response) if expected < 400 else None

    def wait_for(path, condition):
        end = time.monotonic() + 16
        while time.monotonic() < end:
            value = api(path)
            if condition(value):
                return value
            time.sleep(.1)
        raise AssertionError((path, value))

    def task(argv, state, code):
        payload = dict(kind='build_test', command=argv[0], args=argv[1:], env={})
        body = dict(title='SSH test', project_id='demo', pinned_node_id=node, payload=payload,
                    requires_approval=False, retry_on_disconnect=False)
        api('tasks', dict(body, project_id='other'), 422)
        if restart:
            # The browser uses idempotent submission and pins the selected device.
            key = secrets.token_hex(16)
            submission = dict(action='submit', key=key, task=dict(body, affinity='pin_local_only'))
            record = api('task-submissions', submission, 201)['task']
            receipt = api('task-submissions', dict(action='lookup', key=key))
            assert not receipt['created'] and receipt['task']['task_id'] == record['task_id']
        else:
            record = api('tasks', body, 201)
        assert record['state'] == 'awaiting_approval'
        path = 'tasks/' + record['task_id']
        api(path + '/approve', dict(approved=True, reason=None))
        result = wait_for(path, lambda t: t['state'] in ('succeeded', 'failed', 'unknown'))
        assert (result['state'], result['exit_code']) == (state, code), result
        if code == 0:
            assert MARKER in json.dumps(api(path + '/events'))

    for restart in (False, True):
        with subprocess.Popen([str(DAEMON), '--bind', '127.0.0.1:0', '--db', str(temp / 'db.sqlite')],
                              env=env, stdout=subprocess.PIPE) as daemon:
            try:
                url = json.loads(daemon.stdout.readline())['addr']
                catalog = api('builds')['ssh_targets']
                assert len(catalog) == 1 and set(catalog[0]) == {'id', 'endpoint', 'project', 'directory'}
                node = catalog[0]['id']
                pair = dict(id=node, name='loopback')
                if not restart:
                    api('pairing/ssh', pair, 401, auth=False)
                    api('pairing/ssh', dict(pair, id='unlisted'), 400)
                    known.write_text('', encoding='ascii')
                    api('pairing/ssh', pair, 400)
                    assert not api('nodes')
                    known.write_text(f'[127.0.0.1]:{port} {host_key.get_name()} {host_key.get_base64()}\n', encoding='ascii')
                    assert api('pairing/ssh', pair)['node_id'] == node
                wait_for('nodes', lambda nodes: len(nodes) == 1 and nodes[0]['online'])
                api('pairing/ssh', pair, 409)
                task(BUILD, 'succeeded', 0)
                if restart:
                    task(MISSING, 'failed', 127)
                    assert api('nodes/' + node, method='DELETE')['removed']
                    assert not api('nodes')
            finally:
                daemon.terminate()
                daemon.wait(timeout=5)


if __name__ == '__main__':
    logging.getLogger('paramiko').setLevel(logging.CRITICAL)
    with tempfile.TemporaryDirectory(dir=SCRATCH, prefix='orch-ssh-') as folder, socket.socket() as sock:
        with subprocess.Popen([*LINUX, 'python3', '-c', 'import sys; print("ready", flush=True); sys.stdin.read()'],
                              stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as warm:
            try:
                assert warm.stdout.readline().strip() == b'ready'
                check(Path(folder), sock)
            finally:
                warm.stdin.close()
    print('SSH loopback OK: trust, pairing, approval, command, events, restart, failure, removal')
