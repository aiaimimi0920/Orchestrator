"""Real loopback HTTP, no provider credentials. Run with Linux Python 3."""
import io
import json
import os
import runpy
import sys
import tempfile
import threading
import unittest
from contextlib import redirect_stderr
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

supervise = runpy.run_path(str(Path(__file__).resolve().parents[1] / 'cloud-launch.py'))['supervise']


class Reconnect(unittest.TestCase):
    def run_script(self, replies, expected='authorization required'):
        frames, pauses = [], []

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_POST(self):
                frames.append(json.loads(self.rfile.read(int(self.headers['content-length']))))
                reply = replies.pop(0) if replies else 403
                if reply == 'drop':
                    return
                code = reply if isinstance(reply, int) else 200
                data = b'{}' if reply == 'short' else json.dumps(reply).encode()
                self.send_response(code)
                self.send_header('Content-Length', str(len(data) + (16 if reply == 'short' else 0)))
                self.end_headers()
                self.wfile.write(data)

        with HTTPServer(('127.0.0.1', 0), Handler) as server, tempfile.TemporaryDirectory() as tmp:
            base = f'http://127.0.0.1:{server.server_port}'
            thread = threading.Thread(target=server.serve_forever, daemon=True)
            thread.start()
            root, logs = Path(tmp), io.StringIO()
            lock = os.open(root, os.O_RDONLY)
            device = dict(node_id='muse', hub_url=base, node_token='fixture_only')
            (root/'node.json').write_text(json.dumps(device))
            def pause(seconds):
                pauses.append(seconds)
                self.assertLess(len(pauses), 20)
            try:
                with patch.dict(supervise.__globals__, time=SimpleNamespace(sleep=pause)), redirect_stderr(logs):
                    with self.assertRaisesRegex(SystemExit, expected):
                        supervise(base, 'muse', root, [sys.executable, '-c', 'import time; time.sleep(20)'],
                                  b'{}\n', os.environ.copy(), lock, 900)
            finally:
                os.close(lock)
                server.shutdown()
                thread.join()
        self.assertNotIn('fixture_only', logs.getvalue())
        self.assertEqual(len(set(f['session'] for f in frames)), 1)
        self.assertTrue(all(f['mode'] == 'active' and f['action'] == 'poll' for f in frames))
        return logs.getvalue(), pauses, len(frames)

    def test_disconnect_truncation_and_invalid_response(self):
        ok = {'intent': None, 'output': None}
        logs, pauses, count = self.run_script([ok, 'drop', 'short', {}, 503, ok, 429, ok, 401])
        self.assertEqual(count, 9)
        self.assertEqual(pauses, [8, 2, 4, 8, 8, 8, 30, 8])
        self.assertEqual(logs.count('control connection restored'), 2)

    def test_revocation_is_terminal(self):
        logs, pauses, count = self.run_script(['drop', 403, {'intent': None}])
        self.assertNotIn('restored', logs)
        self.assertEqual((pauses, count), ([2], 2))


if __name__ == '__main__':
    unittest.main()
