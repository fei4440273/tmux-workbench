"""Exercise file mutations and race protections using a private temporary workspace."""
import base64
from io import BytesIO
from pathlib import Path
import sys
import tempfile
import zipfile

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'webapp'))
with tempfile.TemporaryDirectory() as tmp:
    import os
    os.environ.update(HOME=tmp, WB_ROOT=tmp, XDG_STATE_HOME=tmp)
    import server
    import file_ops
    from tornado.web import HTTPError

    project = Path(tmp) / '项目'
    project.mkdir()

    def run(op, name=None, **kw):
        data = dict(op=op, path=str(project), name=name, **kw)
        return file_ops.action(project, data, server.open_directory, server.check_document_path)

    def fails(*args, **kw):
        try:
            run(*args, **kw)
        except HTTPError:
            return
        raise AssertionError(f"Expected rejection of {args[0]}")

    run("mkdir", "src")
    run("create", "代码.py")
    revision = run("edit", "代码.py")['revision']
    part = base64.b64encode("print('成功')\n".encode()).decode()
    key = run("save", "代码.py", offset=0, data=part, final=False)['key']
    run("save", "代码.py", offset=len(base64.b64decode(part)), data=part, key=key,
        revision=revision, final=True)
    assert (project / "代码.py").read_bytes() == base64.b64decode(part)*2
    fails("save", "代码.py", offset=0, data=part, revision=revision, final=True)
    fails("create", "代码.py")
    fails("mkdir", ".hidden")
    fails("move", "代码.py", target="../escape")
    (project / "link").symlink_to(tmp, target_is_directory=True)
    fails("move", "代码.py", target="link/escape")
    fails("trash", "link")
    run("move", "代码.py", target="src/代码.py")
    run("copy", "src", target="scripts")
    fails("copy", "src", target="scripts")
    fails("copy", "src", target="src/sub")
    run("zip", names=["src"], target="data.zip")
    run("unzip", "data.zip", target="unzipped")
    assert (project / "unzipped/src/代码.py").read_bytes() == base64.b64decode(part)*2
    key = run("batch", names=["src", "scripts"])["key"]
    result = run("batch-part", key=key)
    with zipfile.ZipFile(BytesIO(base64.b64decode(result["data"]))) as archive:
        assert archive.read("scripts/代码.py") == base64.b64decode(part)*2
    with zipfile.ZipFile(project / "escape.zip", "w") as archive:
        archive.writestr("../escape", "forbidden")
    fails("unzip", "escape.zip", target="unsafe")
    assert not (project / "unsafe").exists()
    run("trash", "scripts")
    item, = run("trash-list")["items"]
    assert item["name"] == "scripts" and not (project / "scripts").exists()
    run("restore", "scripts", key=item["key"])
    assert (project / "scripts/代码.py").read_bytes() == base64.b64decode(part)*2
    print("File creation, editing, conflicts, isolation, archive handling and trash recovery passed")
