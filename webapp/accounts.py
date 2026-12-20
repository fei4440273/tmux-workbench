"""Account records for the single-process workbench.

The original admin secret stays in password.json so the existing offline reset
command and the web password form always use the same credential.
"""

import hashlib
import json
import os
import re
import secrets
import sqlite3
import tempfile
import time
from contextlib import contextmanager
from pathlib import Path


_RESERVED = frozenset(
    "admin root ubuntu nobody daemon bin sys sync games man lp mail news uucp proxy "
    "www-data backup list irc gnats systemd-network systemd-resolve systemd-timesync "
    "messagebus sshd dbus polkitd uuidd operator system".split()
)
_PUBLIC = """
    SELECT id, username, CASE id WHEN 1 THEN 'admin' ELSE 'user' END AS role,
           note, status, created, last_login AS lastLogin
    FROM users
"""


def _uid(value):
    if type(value) is not int or not 0 < value < 2**63:
        raise ValueError("用户编号无效")
    return value


def _credential(value):
    if not isinstance(value, dict):
        raise ValueError("密码记录无效")
    salt, digest = value.get("salt"), value.get("digest")
    if not (
        isinstance(salt, str) and re.fullmatch("[0-9a-f]{48}", salt)
        and isinstance(digest, str) and re.fullmatch("[0-9a-f]{64}", digest)
    ):
        raise ValueError("密码记录无效")
    return {"salt": salt, "digest": digest}


class Accounts:
    def __init__(self, state: Path):
        self._admin = state / "password.json"
        path = state / "accounts.sqlite3"
        try:
            state.mkdir(parents=True, mode=0o700, exist_ok=True)
            path.touch(mode=0o600, exist_ok=True)
            path.chmod(0o600)
            self._db = sqlite3.connect(path, timeout=0.5)
            self._db.row_factory = sqlite3.Row
        except (OSError, sqlite3.Error) as exc:
            raise ValueError("无法打开账号数据库") from exc
        with self._transaction() as db:
            # Deleted IDs must never be reused for a new user's workspace.
            db.execute("""
                CREATE TABLE IF NOT EXISTS users (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    username TEXT NOT NULL UNIQUE COLLATE NOCASE,
                    note TEXT NOT NULL DEFAULT '',
                    status TEXT NOT NULL CHECK (status IN ('pending','active','disabled','rejected')),
                    created INTEGER NOT NULL,
                    last_login INTEGER,
                    salt TEXT,
                    digest TEXT,
                    CHECK ((id=1 AND username='admin' AND status='active'
                            AND salt IS NULL AND digest IS NULL)
                        OR (id>1 AND username!='admin' AND salt IS NOT NULL AND digest IS NOT NULL))
                )
            """)
            db.execute(
                "INSERT INTO users(id, username, status, created) VALUES (1, 'admin', 'active', ?) "
                "ON CONFLICT(id) DO NOTHING",
                (int(time.time()),),
            )

            # A newly created or restored database must not claim a different
            # person's old container or disk, even if a numeric ID is reused.
            db.execute("""CREATE TABLE IF NOT EXISTS workspace_keys(
                           uid INTEGER PRIMARY KEY, key TEXT NOT NULL UNIQUE)""")

            db.execute("""CREATE TABLE IF NOT EXISTS trusted_devices(
                token_hash TEXT PRIMARY KEY, uid INTEGER NOT NULL,
                credential_version TEXT NOT NULL, expires INTEGER NOT NULL)""")
            db.execute("CREATE INDEX IF NOT EXISTS device_owner ON trusted_devices(uid)")
            db.execute("DELETE FROM trusted_devices WHERE expires<=?", (int(time.time()),))

    @staticmethod
    def _fingerprint(value):
        return hashlib.sha256(value.encode()).hexdigest()

    def trusted_device(self, token):
        if not token or not re.fullmatch(r"[A-Za-z0-9_-]{43}", token):
            return None
        with self._transaction() as db:
            row = db.execute("""SELECT d.uid,u.username,d.expires,d.credential_version
                FROM trusted_devices d JOIN users u ON d.uid=u.id
                WHERE token_hash=? AND expires>? AND u.status='active'""",
                (self._fingerprint(token), int(time.time()))).fetchone()
        if row:
            # Also invalidate devices if the admin password was reset offline.
            credential = self.credential(row["uid"])
            if credential and row["credential_version"] == self._fingerprint(credential["digest"]):
                return dict(username=row["username"], expires=row["expires"])

    def remember_device(self, uid, previous, *, renew):
        uid = _uid(uid)
        token = secrets.token_urlsafe(32)
        now = int(time.time())
        version = self._fingerprint(self.credential(uid)["digest"])
        with self._transaction() as db:
            db.execute("DELETE FROM trusted_devices WHERE expires<=?", (now,))
            old = self._fingerprint(previous)
            if renew:
                expires = now + 30 * 86400
            else:
                row = db.execute("""SELECT expires FROM trusted_devices
                    WHERE token_hash=? AND uid=? AND credential_version=?""", (old, uid, version)).fetchone()
                if not row:
                    raise ValueError("设备信任已失效，请输入密码登录")
                expires = row[0]
            db.execute("DELETE FROM trusted_devices WHERE token_hash=?", (old,))
            db.execute("INSERT INTO trusted_devices VALUES (?,?,?,?)",
                       (self._fingerprint(token), uid, version, expires))
        return token, expires

    def forget_device(self, token):
        if token:
            with self._transaction() as db:
                db.execute("DELETE FROM trusted_devices WHERE token_hash=?", (self._fingerprint(token),))

    def forget_user_devices(self, uid):
        with self._transaction() as db:
            db.execute("DELETE FROM trusted_devices WHERE uid=?", (_uid(uid),))

    def workspace_key(self, uid):
        with self._transaction() as db:
            db.execute("INSERT OR IGNORE INTO workspace_keys(uid, key) VALUES (?, ?)",
                       (_uid(uid), secrets.token_hex(16)))
            return db.execute("SELECT key FROM workspace_keys WHERE uid=?", (uid,)).fetchone()[0]

    @contextmanager
    def _transaction(self):
        try:
            with self._db as db:
                yield db
        except sqlite3.Error as exc:
            raise ValueError("无法读写账号数据库，请稍后重试") from exc

    def get(self, uid):
        with self._transaction() as db:
            row = db.execute(_PUBLIC + " WHERE id=?", (_uid(uid),)).fetchone()
            return dict(row) if row else None

    def find(self, username):
        if not isinstance(username, str) or not username.isascii():
            return None
        with self._transaction() as db:
            row = db.execute(_PUBLIC + " WHERE username=?", (username.strip().lower(),)).fetchone()
            return dict(row) if row else None

    def list_users(self):
        with self._transaction() as db:
            rows = db.execute(_PUBLIC + " ORDER BY (status='pending') DESC, id DESC")
            return [dict(row) for row in rows]

    def credential(self, uid):
        if _uid(uid) == 1:
            try:
                return _credential(json.loads(self._admin.read_text(encoding="utf-8")))
            except FileNotFoundError:
                return None
            except (OSError, ValueError) as exc:
                raise ValueError("无法读取管理员密码记录") from exc
        with self._transaction() as db:
            row = db.execute("SELECT salt, digest FROM users WHERE id=?", (uid,)).fetchone()
            return _credential(dict(row)) if row else None

    def register(self, username, note, credential):
        if not isinstance(username, str) or not username.isascii():
            raise ValueError("用户名只能使用英文字母、数字、下划线和短横线")
        username = username.strip().lower()
        if not re.fullmatch("[a-z][a-z0-9_-]{2,23}", username):
            raise ValueError("用户名需以字母开头，长度为 3 至 24 位，仅可使用字母、数字、下划线和短横线")
        if username in _RESERVED:
            raise ValueError("该用户名已被保留，请换一个用户名")
        if not isinstance(note, str) or len(note) > 120 or re.search(r"[\x00\ud800-\udfff]", note):
            raise ValueError("申请说明应为不超过 120 字的文本")
        secret = _credential(credential)
        with self._transaction() as db:
            cursor = db.execute(
                "INSERT INTO users(username,note,status,created,salt,digest) "
                "VALUES (?,?,'pending',?,?,?) ON CONFLICT(username) DO NOTHING",
                (username, note.strip(), int(time.time()), secret["salt"], secret["digest"]),
            )
            if not cursor.rowcount:
                raise ValueError("该用户名已存在，请勿重复申请")
            uid = cursor.lastrowid
        return self.get(uid)

    def set_status(self, uid, status):
        if _uid(uid) == 1:
            raise ValueError("无法更改管理员状态")
        if status not in ("active", "disabled", "rejected"):
            raise ValueError("账号状态无效")
        with self._transaction() as db:
            if not db.execute("UPDATE users SET status=? WHERE id=?", (status, uid)).rowcount:
                raise ValueError("用户不存在")
        return self.get(uid)

    def set_password(self, uid, credential):
        secret = _credential(credential)
        if _uid(uid) == 1:
            try:
                with tempfile.NamedTemporaryFile("w", dir=self._admin.parent, delete=False) as tmp:
                    try:
                        json.dump(secret, tmp)
                        tmp.flush()
                        os.fsync(tmp.fileno())
                        os.replace(tmp.name, self._admin)
                    finally:
                        Path(tmp.name).unlink(missing_ok=True)
            except OSError as exc:
                raise ValueError("无法更新管理员密码") from exc
        else:
            with self._transaction() as db:
                if not db.execute(
                    "UPDATE users SET salt=?, digest=? WHERE id=?",
                    (secret["salt"], secret["digest"], uid),
                ).rowcount:
                    raise ValueError("用户不存在")
        return self.get(uid)

    def touch_login(self, uid):
        with self._transaction() as db:
            if not db.execute(
                "UPDATE users SET last_login=? WHERE id=? AND status='active'",
                (int(time.time()), _uid(uid)),
            ).rowcount:
                raise ValueError("账号未启用")
        return self.get(uid)

    def delete(self, uid):
        if _uid(uid) == 1:
            raise ValueError("无法删除管理员")
        with self._transaction() as db:
            if not db.execute(
                "DELETE FROM users WHERE id=? AND status IN ('disabled','rejected')", (uid,)
            ).rowcount:
                raise ValueError("只能删除已禁用或已拒绝的账号")
