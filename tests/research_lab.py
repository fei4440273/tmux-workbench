"""Isolated tests for project-local research lab data and read boundaries."""
from pathlib import Path
import base64
import io
import os
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'webapp'))
with tempfile.TemporaryDirectory(prefix='wb-lab-') as tmp:
    root = Path(tmp)
    os.environ.update(HOME=tmp, WB_ROOT=tmp, XDG_STATE_HOME=str(root / 'state'))
    import server
    import research_lab as lab

    project = root / 'example'
    project.mkdir()

    def call(op, **params):
        return lab.action(project, {**dict(project=str(project), op=op), **params},
                          server.open_directory, server.check_document_path)

    def denied(op, **params):
        try:
            call(op, **params)
        except lab.HTTPError:
            return
        raise AssertionError(f'{op} should reject invalid arguments')

    assert call('list') == dict(runs=[], snapshots=[])
    assert not (project / lab.STORE).exists()
    record = call('save', title='基线', params='lr=0.1')['runs'][0]
    saved = call('save', title='基线', id=record['id'], version=1, result='OK')['runs'][0]
    assert saved['created'] == record['created'] and saved['version'] == 2
    denied('save', title='stale', id=record['id'], version=1)
    denied('save', title='other project', project=str(root))
    assert call('list')['runs'] == [saved]

    (project / 'metrics.csv').write_text('step,loss,accuracy\n' + ''.join(
        f'{i},{99 if i == 3931 else 0},0.7\n' for i in range(10000)))
    data = call('curve', path='metrics.csv')
    assert data['total'] == 10000 and 0 < len(data['points']) <= 1500
    assert (3931, 99) in data['points'] and data['x'] == 'step'
    assert call('curve', path='metrics.csv', metric='accuracy')['last'] == .7
    (project / 'loss.log').write_text('Epoch 1/50 loss=0.5\nEpoch 2/50 loss=2.31e-4')
    assert call('curve', path='loss.log')['points'] == [(1, .5), (2, 2.31e-4)]
    (root / 'outside.csv').write_text('a,b\n1,2')
    (project / 'link.csv').symlink_to(root / 'outside.csv')
    for name in ('link.csv', '../outside.csv', str(root / 'outside.csv'), '.data.csv'):
        denied('curve', path=name)

    (project / 'train.py').write_text('print(42)')
    (project / 'linked.py').symlink_to(root / 'outside.csv')
    (project / '.hidden.yaml').write_text('hidden: yes')
    (project / 'config').mkdir()
    (project / 'config' / '实验.json').write_text('{}')
    archive = call('snapshot', title='v1')['snapshots'][0]
    assert archive['count'] == 2
    (project / 'train.py').write_text('print(43)')
    data = call('export', id=archive['id'])
    with zipfile.ZipFile(io.BytesIO(base64.b64decode(data['data']))) as zf:
        assert set(zf.namelist()) == {'train.py', 'config/实验.json'}
        assert zf.read('train.py') == b'print(42)'
    denied('export', id='../outside')
    (project / lab.STORE).rename(project / '.old')
    (project / lab.STORE).symlink_to(root)
    denied('save', title='unsafe')
    assert not (root / lab.INDEX).exists()
    print('Experiment edits, metric sampling, snapshots and project isolation passed')
