"""固定出口检查：结果只有出口核对无误才发布，失败时清掉旧数据；进度查询只认编号。"""
import json
import socket
from unittest import main
from unittest.mock import patch

from testkit import Sandbox


class Quality(Sandbox):
    def setUp(self):
        super().setUp()
        self.quality = self.service('quality')
        self.replies = {}

    def fetch(self, path, head=False):
        if path == 'api.ipify.org':
            return self.quality.EXIT.encode(), [200, 1, 2, 3, 4]
        reply = self.replies.get(path, (b'', 200))
        if isinstance(reply, Exception):
            raise reply
        if head and reply[1] == 'no-head':
            return b'', [405, 1, 2, 3, 4]
        return reply[0], [200 if reply[1] == 'no-head' else reply[1], 1, 2, 3, 4]

    def run_all(self):
        with patch.object(self.quality, 'fetch', side_effect=self.fetch):
            self.quality.run()
        out = json.loads((self.root / 'var/lib/smartrealm-monitor/quality.json').read_text())
        return out, {x['site']: x for x in out['rows']}

    def test_results(self):
        self.replies = {
            'claude.ai/cdn-cgi/trace': (b'ip=1.2.3.4\nloc=HK\n', 200),
            'gemini.google.com': (b'HTTP/2 403\r\ncf-mitigated: challenge\r\n', 403),
            'www.kimi.com': (b'', 'no-head'),
            'grok.com/cdn-cgi/trace': ValueError('unverified source'),
            'www.githubstatus.com/api/v2/summary.json': (b'{"status":{"indicator":"none"}}', 200),
        }
        out, rows = self.run_all()
        self.assertNotIn('error', out)
        self.assertEqual(set(rows), set(self.quality.SITES))
        self.assertEqual(rows['Claude']['data'][1], 451)  # 能连上，但出口在不支持的地区
        self.assertTrue(rows['Gemini']['challenge'])
        self.assertEqual(rows['Kimi']['data'][1], 200)
        self.assertEqual((rows['Grok']['data'][1], rows['Grok']['ok'], rows['Grok']['count']), (0, 0, 1))
        self.assertEqual(rows['GitHub']['official'], '平台正常')

    def test_wrong_exit_replaces_old_results_with_an_error(self):
        self.run_all()
        with patch.object(self.quality, 'fetch', return_value=(b'198.51.100.99', [200, 1, 2, 3, 4])):
            self.quality.run()
        out = json.loads((self.root / 'var/lib/smartrealm-monitor/quality.json').read_text())
        self.assertEqual((out['error'], out['rows']), (True, []))

    def ask(self, index):
        ours, theirs = socket.socketpair()
        with ours, patch.object(self.quality, 'fetch', side_effect=self.fetch):
            self.quality.path_step(theirs, index)
            return ours.recv(4096)

    def test_path_step_only_takes_known_numbers(self):
        self.assertEqual(json.loads(self.ask(0))['site'], 'Claude')
        for index in (-1, len(self.quality.SITES)):
            self.assertEqual(self.ask(index), b'')
        self.replies = {'claude.ai/cdn-cgi/trace': OSError('down')}
        self.assertEqual(json.loads(self.ask(0))['code'], 0)


if __name__ == '__main__':
    main()
