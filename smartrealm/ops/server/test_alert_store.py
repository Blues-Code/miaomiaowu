import sqlite3
import tempfile
import unittest
from pathlib import Path

import alert_store as store


class Alerts(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.path = Path(temp.name) / 'notifications.sqlite'
        self.entry = dict(config=dict(enabled=False, wxpusherUid='test'), sent={'a': 1},
                          active=['a'], logs=[dict(time=5, n=n) for n in range(24)])
        self.state = dict(sharedWxPusherToken='enc:v1:test', users={'a': self.entry})

    def test_migrate_and_append(self):
        state = store.load(self.path, lambda: self.state)
        self.assertEqual(self.path.stat().st_mode & 0o777, 0o600)
        self.assertEqual(state['users']['a']['logs'], self.entry['logs'][:20])
        state['users']['a']['config']['enabled'] = True
        store.save(self.path, state, ('a', dict(time=5, n=99)))
        store.save(self.path, state)
        result = store.load(self.path, self.fail)
        self.assertTrue(result['users']['a']['config']['enabled'])
        self.assertEqual(result['users']['a']['logs'][0]['n'], 99)
        db = sqlite3.connect(self.path)
        self.addCleanup(db.close)
        self.assertEqual(store._read(db, -1)['users']['a']['logs'][1:], self.entry['logs'])

    def test_migration_transaction_and_admin(self):
        with self.assertRaises(KeyError):
            store.load(self.path, lambda: dict(users={'a': {}}, sharedWxPusherToken=''))
        self.state['users'] = {'__legacy_admin__': self.entry}
        state = store.load(self.path, lambda: self.state)
        state['users']['admin'] = state['users'].pop('__legacy_admin__')
        store.save(self.path, state, adopted='admin')
        self.assertEqual(store.load(self.path, self.fail), state)
