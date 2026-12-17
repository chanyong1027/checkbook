"""장기 사본(noip.py) 시험. 실행: python3 -m unittest discover -s deploy/report/tests

합성 로그 줄만 쓴다(IP는 문서용 대역, 브라우저 ID는 합성 UUID).
"""
import gzip
import hashlib
import io
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout

sys.path.insert(0, os.path.join(os.path.dirname(__file__), ".."))
import noip  # noqa: E402

VID = b"00000000-0000-4000-8000-000000000001"


def line(ip=b"203.0.113.7", day=b"15/Nov/2026", target=b"/ev?t=act&k=search&id=" + VID, referer=b"https://checkbook.site/"):
    return (ip + b" - - [" + day + b":01:02:03 +0000] \"POST " + target + b" HTTP/2.0\" 204 0 \"" + referer
            + b"\" \"Mozilla/5.0\" rt=0.000 urt=-\n")


class ConvertTest(unittest.TestCase):

    def setUp(self):
        noip.salt.clear()

    def test_IP_해시는_예전과_같다(self):
        noip.salt[b"15/Nov/2026"] = b"s" * 16
        out = noip.convert(line(target=b"/api/search?code=1"))
        expected = hashlib.sha256(b"s" * 16 + b"203.0.113.7").hexdigest()[:10].encode()
        self.assertEqual(out, line(ip=expected, target=b"/api/search?code=1"))

    def test_비컨_ID는_원문이_남지_않고_같은_날은_같은_해시(self):
        a = noip.convert(line())
        b = noip.convert(line(target=b"/ev?t=out&k=map&id=" + VID))
        self.assertNotIn(VID, a)
        self.assertNotIn(b"4000-8000", a)
        id_a = a.split(b"id=")[1].split(b" ")[0]
        id_b = b.split(b"id=")[1].split(b" ")[0]
        self.assertEqual(id_a, id_b)
        self.assertRegex(id_a.decode(), r"^[0-9a-f]{10}$")

    def test_다른_날은_다른_해시(self):
        a = noip.convert(line(day=b"15/Nov/2026"))
        b = noip.convert(line(day=b"16/Nov/2026"))
        self.assertNotEqual(a.split(b"id=")[1][:10], b.split(b"id=")[1][:10])

    def test_ID와_IP의_해시는_같은_값이어도_다르다(self):
        # 같은 소금이라도 IP 자리 값과 ID 자리 값이 같은 해시로 맞춰지지 않게 구분한다
        out = noip.convert(line(ip=VID))
        self.assertNotEqual(out.split(b" ")[0], out.split(b"id=")[1][:10])

    def test_ID가_중간에_있어도_바꾸고_다른_쿼리는_그대로(self):
        out = noip.convert(line(target=b"/ev?t=visit&id=" + VID + b"&lib=1"))
        self.assertIn(b"\"POST /ev?t=visit&id=", out)
        self.assertTrue(out.split(b"id=")[1][10:].startswith(b"&lib=1 HTTP/2.0\""))

    def test_ID_없는_비컨과_다른_경로는_IP만_바뀐다(self):
        noip.salt[b"15/Nov/2026"] = b"s" * 16
        for target in (b"/ev?t=err&m=x&at=y", b"/api/search?id=" + VID, b"/ev?t=visit&vid=abc&lib=0"):
            before = line(target=target)
            out = noip.convert(before)
            self.assertEqual(out.split(b" ", 1)[1], before.split(b" ", 1)[1], target)

    def test_도서관_탐색_신호는_값이_그대로_남는다(self):
        # 모은 뒤 판단(첫 탐색 300건)은 이 사본으로 센다
        target = b"/ev?t=lib&w=1&s=GOAL&f=640&fb=2&mb=330&e=1310&bc=2&c=10&h=5&u=0"
        self.assertIn(b'"POST ' + target + b' HTTP/2.0"', noip.convert(line(target=target)))

    def test_모양이_틀린_ID도_원문을_남기지_않는다(self):
        out = noip.convert(line(target=b"/ev?t=act&k=search&id=hello-world"))
        self.assertNotIn(b"hello-world", out)

    def test_ID가_여러_번_실려도_모두_바꾼다(self):
        out = noip.convert(line(target=b"/ev?t=act&id=" + VID + b"&id=" + VID.replace(b"0001", b"0002")))
        self.assertNotIn(b"4000-8000", out)

    def test_사용자_에이전트_안의_요청_흉내는_건드리지_않는다(self):
        before = line(target=b"/api/x").replace(b'"Mozilla/5.0"', b'"x\\x22POST /ev?id=keepme"')
        self.assertIn(b"id=keepme", noip.convert(before))

    def test_빈_ID는_그대로(self):
        out = noip.convert(line(target=b"/ev?t=act&k=search&id=&x=1"))
        self.assertIn(b"id=&x=1", out)

    def test_공백_없는_이상한_줄은_그대로(self):
        self.assertEqual(noip.convert(b"garbage\n"), b"garbage\n")


class MainTest(unittest.TestCase):

    def test_원본을_읽어_권한을_지키며_사본을_만든다(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = os.path.join(d, "nginx"), os.path.join(d, "backup")
            os.makedirs(src)
            with open(os.path.join(src, "access.log"), "wb") as f:
                f.write(line(ip=b"203.0.113.8"))
            with gzip.open(os.path.join(src, "access.log.2.gz"), "wb") as f:
                f.write(line())
            with redirect_stdout(io.StringIO()):
                noip.main([os.path.join(src, "access.log*"), out])
            names = os.listdir(out)
            self.assertEqual(len(names), 1)
            self.assertRegex(names[0], r"^access-noip-upto-\d{4}-\d{2}-\d{2}\.log$")
            path = os.path.join(out, names[0])
            self.assertEqual(os.stat(out).st_mode & 0o777, 0o700)
            self.assertEqual(os.stat(path).st_mode & 0o777, 0o600)
            with open(path, "rb") as f:
                body = f.read()
            self.assertEqual(body.count(b"\n"), 2)
            for raw in (VID, b"203.0.113.7", b"203.0.113.8"):
                self.assertNotIn(raw, body)

    def test_상한을_넘으면_오래된_사본부터_지우고_방금_만든_것은_남긴다(self):
        with tempfile.TemporaryDirectory() as d:
            src, out = os.path.join(d, "nginx"), os.path.join(d, "backup")
            os.makedirs(src)
            os.makedirs(out)
            with open(os.path.join(src, "access.log"), "wb") as f:
                f.write(line() * 10)
            old = os.path.join(out, "access-noip-upto-2000-01-01.log")
            with open(old, "wb") as f:
                f.write(b"x" * 2048)
            with redirect_stdout(io.StringIO()):
                noip.main([os.path.join(src, "access.log*"), out, "0.001"])  # 상한 약 1KB
            self.assertFalse(os.path.exists(old))
            self.assertEqual(len(os.listdir(out)), 1)


if __name__ == "__main__":
    unittest.main()
