import unittest

from computer_hw import clean_hw


class CleanHwTest(unittest.TestCase):
    def test_keeps_valid_fields(self):
        raw = {
            'serial': ' DH12345VK ', 'productName': 'MacBook Pro (14-inch, Nov 2023)', 'chip': 'Apple M3',
            'cpuCores': 8, 'memoryGB': 16, 'diskFreeGB': 44.7123, 'batteryPercent': 98, 'charging': True,
            'batteryHealth': 78, 'displays': ['内建 Color LCD · 3024x1964'], 'lanIp': '192.168.124.19',
        }
        got = clean_hw(raw)
        self.assertEqual(got['serial'], 'DH12345VK')
        self.assertEqual(got['memoryGB'], 16.0)
        self.assertEqual(got['diskFreeGB'], 44.7)
        self.assertIs(got['charging'], True)
        self.assertEqual(got['displays'], ['内建 Color LCD · 3024x1964'])

    def test_drops_bad_values(self):
        got = clean_hw({
            'serial': 'A' * 200, 'cpuCores': True, 'batteryPercent': 150, 'memoryGB': -1,
            'chip': 'bad\x00chip', 'displays': ['x'] * 20 + [123], 'unknown': 'boom', 'charging': 'yes',
        })
        self.assertEqual(len(got['serial']), 64)        # 超长截断
        self.assertNotIn('cpuCores', got)               # bool 不能当 int
        self.assertNotIn('batteryPercent', got)         # 越界
        self.assertNotIn('memoryGB', got)               # 负数
        self.assertNotIn('chip', got)                   # 不可打印字符
        self.assertEqual(len(got['displays']), 8)       # 限条数
        self.assertNotIn('unknown', got)                # 未知键
        self.assertNotIn('charging', got)               # 类型不符

    def test_empty_or_invalid_returns_none(self):
        self.assertIsNone(clean_hw(None))
        self.assertIsNone(clean_hw('not a dict'))
        self.assertIsNone(clean_hw({'serial': '   '}))


if __name__ == '__main__':
    unittest.main()
