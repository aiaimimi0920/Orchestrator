"""Exercise the exact embedded runner without contacting a provider or building locally."""
import base64
import contextlib
import hashlib
import io
import json
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch
import zipfile

RUNNER = (Path(__file__).parents[1] / 'src/builds/runner.py').read_text(encoding='utf-8')
TARGET = 'x86_64-unknown-linux-gnu'
SOURCE = 'fn main() {}\n'
ELF = b'\x7fELF\x02\x01\x01' + bytes(11) + b'\x3e\0' + bytes(44)


class RunnerTest(unittest.TestCase):
    def execute(self, *, failure=False, project=False, standalone=None, missing=()):
        provider = 'antigravity_remote' if standalone else 'muse_vm'
        spec = dict(id='fixture', resource_id='resource', provider=provider, target=TARGET,
                    commit=hashlib.sha256(SOURCE.encode()).hexdigest(), project='orch-probe',
                    profile='rust-smoke', timeout_secs=300)
        cfg = dict(spec=spec, probe=SOURCE)
        if project:
            spec.update(project='org/repo', commit='a'*40, profile='release')
            cfg = dict(spec=spec, script='ci/build.sh', output='target/release/app')
        script = RUNNER.replace('__ORCH_INPUT__', base64.b64encode(json.dumps(cfg).encode()).decode())
        root = Path(tempfile.mkdtemp(prefix='orch-runner-test-')).resolve()
        stdout = io.StringIO()
        with patch.object(Path, 'home', return_value=standalone or root), \
                patch('platform.system', return_value='Linux'), patch('platform.machine', return_value='x86_64'), \
                patch('tempfile.mkdtemp', return_value=str(root)), contextlib.redirect_stdout(stdout), \
                patch('shutil.which', side_effect=lambda name: None if name in missing else '/bin/' + name), \
                patch('subprocess.check_output') as info, patch('subprocess.Popen') as child:
            info.side_effect = ['host: '+TARGET+'\nrelease: 1.90.0\n', b'https://github.com/org/repo.git\n', b'b'*40]
            child.return_value.wait.return_value = 101 if failure else 0

            def fake(cmd, **kwargs):
                self.assertNotIn('SYNTHETIC_SESSION_SECRET', kwargs['env'])
                self.assertEqual(Path(kwargs['env']['CARGO_HOME']), root / 'cargo')
                self.assertEqual(kwargs['cwd'], root / 'source')
                kwargs['stdout'].write(b'never return this line error[E0123]\n')
                if cmd[:2] == ('cargo', 'build') and not failure:
                    out = root / 'source/target/release/orch-probe'
                    out.parent.mkdir(parents=True)
                    out.write_bytes(ELF)
                return child.return_value

            child.side_effect = fake
            with patch.dict('os.environ', SYNTHETIC_SESSION_SECRET='not-a-secret'), self.assertRaises(SystemExit) as exit_code:
                exec(compile(script, 'cloud-runner', 'exec'), {})
            export = standalone / 'orch-probe-fixture' if standalone and not project else root
            receipt = json.loads((export / 'receipt.json').read_text(encoding='utf-8'))
            self.assertEqual(receipt['manifest']['exit_code'], exit_code.exception.code)
            self.assertNotIn('never return this line', stdout.getvalue() + json.dumps(receipt))
            return receipt, [a.args[0] for a in child.call_args_list]

    def test_synthetic_probe(self):
        r, commands = self.execute()
        self.assertEqual(commands[:2], [('cargo', 'build', '--offline', '--release'),
                                        ('cargo', 'test', '--offline', '--locked', '--release')])
        self.assertEqual(len(commands), 3)
        self.assertEqual(r['lines'], ['source ok', 'build ok', 'test ok'])
        body = base64.b64decode(r['zip_base64'], validate=True)
        self.assertEqual(hashlib.sha256(body).hexdigest(), r['manifest']['sha256'])
        with zipfile.ZipFile(io.BytesIO(body)) as archive:
            self.assertEqual(archive.namelist(), ['result.bin'])
            self.assertEqual(archive.read('result.bin'), ELF)

    def test_standalone_exports_only_the_probe_and_never_overwrites(self):
        home = Path(tempfile.mkdtemp(prefix='orch-viewer-')).resolve()
        receipt, _ = self.execute(standalone=home)
        export = home / 'orch-probe-fixture'
        self.assertEqual({p.name for p in export.iterdir()}, {'receipt.json', 'build.zip'})
        self.assertEqual((export / 'build.zip').read_bytes(), base64.b64decode(receipt['zip_base64']))
        with self.assertRaises(FileExistsError):
            self.execute(standalone=home)
        failed = Path(tempfile.mkdtemp(prefix='orch-viewer-')).resolve()
        self.execute(standalone=failed, failure=True)
        self.assertEqual([p.name for p in (failed / 'orch-probe-fixture').iterdir()], ['receipt.json'])
        repo = Path(tempfile.mkdtemp(prefix='orch-viewer-')).resolve()
        self.execute(standalone=repo, project=True)
        self.assertFalse(list(repo.iterdir()))

    def test_missing_tools_are_reported_before_source_or_build(self):
        for missing in [('rustc',), ('cargo',), ('rustc', 'cargo')]:
            with self.subTest(missing=missing):
                r, commands = self.execute(missing=missing)
                self.assertFalse(commands)
                self.assertEqual(r['lines'], [t+' lookup failed' for t in missing] + ['toolchain failed'])
                self.assertEqual(r['manifest']['exit_code'], 1)
                self.assertEqual(r['platform']['toolchain'], 'unknown')
                self.assertEqual(r['zip_base64'], '')

    def test_failed_compile_is_not_retried_or_packaged(self):
        r, commands = self.execute(failure=True)
        self.assertEqual(len(commands), 1)
        self.assertEqual(r['lines'], ['source ok', 'build failed', 'rustc E0123'])
        self.assertEqual(r['manifest']['exit_code'], 101)
        self.assertEqual(r['zip_base64'], '')

    def test_wrong_commit_never_runs_project_code(self):
        r, commands = self.execute(project=True)
        self.assertFalse(commands)
        self.assertEqual(r['lines'], ['source failed'])
        self.assertNotEqual(r['manifest']['exit_code'], 0)


if __name__ == '__main__':
    unittest.main()
