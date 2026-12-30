"""Run by the operator in the installed workspace, never via an incoming job."""
import hashlib
import json
import os
from pathlib import Path
import re
from statistics import median
import sys
import time

sys.path.insert(0, str(Path(__file__).resolve().parent))
from evaluator.sandbox import run
from evaluator.verify import pin_local_engine

PROGRAM = "value=0\nfor n in range(5_000_000):\n    value=(value+n*n)%1000000007\nprint(value)"
EXPECTED = str(4_999_999 * 5_000_000 * 9_999_999 // 6 % 1000000007)


def measure(profile):
    path = Path(Path('compute.path').read_text('utf8').strip())
    if not path.is_absolute():
        raise ValueError('invalid config path')
    cfg = json.loads(path.read_text('utf8'))
    image = cfg['profiles'][profile]
    if not re.fullmatch('sha256:[a-f0-9]{64}', image):
        raise ValueError('unpinned image')
    if 'docker' in cfg:
        os.environ['PATH'] = str(Path(cfg['docker']).parent) + os.pathsep + os.environ['PATH']
    pin_local_engine()
    times = []
    for _ in range(8):
        r = run(image, dict(mode='run', input='', files={'main.py': PROGRAM}, timeMs=15000), 256, 15)
        if r['output'].strip() != EXPECTED or r['ms'] <= 0:
            raise ValueError('calibration failed')
        times.append(r['ms'])
    middle = median(times[1:])
    deps = cfg.get('dependencies', {})
    data = json.dumps([cfg['profiles'], deps], separators=(',', ':'), ensure_ascii=False)
    return {profile: dict(workload='sum_squares_v2', medianMs=middle,
                          madMs=median(abs(x - middle) for x in times[1:]),
                          measuredAt=time.time_ns() // 1000000,
                          environment=hashlib.sha256(data.encode()).hexdigest(),
                          dependencies=deps.get(profile, []))}


if __name__ == '__main__':
    print(json.dumps(measure(sys.argv[1])))
