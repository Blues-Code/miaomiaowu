"""Host-only notification storage. Callers supply encrypted configuration."""
import json
import os
import sqlite3
from contextlib import closing


def _write(db, state):
    db.execute("INSERT OR REPLACE INTO settings VALUES(1,?)",
               (state['sharedWxPusherToken'],))
    for name, entry in state['users'].items():
        runtime = {k: v for k, v in entry.items() if k not in ('config', 'logs')}
        db.execute("INSERT OR REPLACE INTO alert_users VALUES(?,?,?)",
                   (name, json.dumps(entry['config']), json.dumps(runtime)))


def _append(db, name, rec):
    db.execute("INSERT INTO push_history(username,stamp,record) VALUES(?,?,?)",
               (name, rec.get('time'), json.dumps(rec)))


def _read(db, limit=20):
    token, = db.execute("SELECT token FROM settings WHERE id=1").fetchone()
    users = {}
    for name, config, runtime in db.execute("SELECT * FROM alert_users"):
        rows = db.execute("SELECT record FROM push_history WHERE username=? ORDER BY id DESC LIMIT ?",
                          (name, limit))
        users[name] = dict(json.loads(runtime), config=json.loads(config),
                           logs=[json.loads(r[0]) for r in rows])
    return dict(users=users, sharedWxPusherToken=token)


def load(path, legacy):
    os.close(os.open(path, os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW, 0o600))
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('BEGIN IMMEDIATE')
        version, = db.execute('PRAGMA user_version').fetchone()
        if version == 0:
            state = legacy()
            db.execute("CREATE TABLE settings(id INTEGER PRIMARY KEY, token TEXT NOT NULL)")
            db.execute("CREATE TABLE alert_users(username TEXT PRIMARY KEY, config TEXT NOT NULL, runtime TEXT NOT NULL)")
            db.execute("CREATE TABLE push_history(id INTEGER PRIMARY KEY, username TEXT NOT NULL, stamp INTEGER, record TEXT NOT NULL)")
            db.execute("CREATE INDEX user_history ON push_history(username,id)")
            _write(db, state)
            for name, entry in state['users'].items():
                for rec in reversed(entry.get('logs', [])):
                    _append(db, name, rec)
            if _read(db, -1) != state:
                raise ValueError('告警迁移比对失败')
            db.execute('PRAGMA user_version=1')
        elif version != 1:
            raise ValueError('不支持的告警数据库版本')
        return _read(db)


def save(path, state, event=None, adopted=None):
    with closing(sqlite3.connect(path.as_uri() + '?mode=rw', uri=True)) as db, db:
        if adopted:
            db.execute("UPDATE push_history SET username=? WHERE username='__legacy_admin__'", (adopted,))
            db.execute("DELETE FROM alert_users WHERE username='__legacy_admin__'")
        _write(db, state)
        if event:
            _append(db, *event)
