"""Access mode "network-wide": a second listener for other computers, guarded by a firewall."""

import http.client as httpclient
import json
import time
import unittest

from mcp_client import BASE, MCP_URL, TOKEN, LegacySession, evaluate, http

NET_PORT = 23139

MAC_IFCONFIG = """lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
en0: flags=8863<UP,BROADCAST,SMART,RUNNING,SIMPLEX,MULTICAST> mtu 1500
\tinet 192.168.1.122 netmask 0xffffff00 broadcast 192.168.1.255
utun4: flags=8051<UP,POINTOPOINT,RUNNING,MULTICAST> mtu 1400
\tinet 129.27.170.187 --> 129.27.170.187 netmask 0xfffff800
"""
LINUX_IP = """1: lo    inet 127.0.0.1/8 scope host lo\\       valid_lft forever preferred_lft forever
2: eth0    inet 10.1.0.42/16 brd 10.1.255.255 scope global eth0\\       valid_lft forever
5: tun0    inet 10.8.0.6 peer 10.8.0.5/32 scope global tun0\\       valid_lft forever
"""
WINDOWS_IPCONFIG = """Windows IP Configuration

Ethernet adapter Ethernet:

   Connection-specific DNS Suffix  . : lan
   IPv4 Address. . . . . . . . . . . : 192.168.178.20
   Subnet Mask . . . . . . . . . . . : 255.255.255.0
   Default Gateway . . . . . . . . . : 192.168.178.1
"""


def net(**prefs):
    sets = "".join(f"Zotero.Prefs.set('zoteromcp.network.{k}', {json.dumps(v)});" for k, v in prefs.items())
    evaluate(f"{sets} await Zotero.Promise.delay(400); return true;")


def status():
    return evaluate("return await Zotero.ZoteroMCP.Network.status();")


def get(host, path="/zotero-mcp/ping", token=TOKEN, headers=None):
    """(status, body) or ('refused', reason) when the connection is cut"""
    try:
        r = http("GET", f"http://{host}:{NET_PORT}{path}", token=token, headers=headers, timeout=5)
        return r.status, r.body
    except Exception as e:
        return "refused", type(e).__name__


class Network(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        net(port=NET_PORT, mode="local", allowOwnNetworks=True, allowPrivate=False, allow="")
        evaluate("Zotero.ZoteroMCP.Network.clearBlocks(); return true;")
        own = evaluate("return await Zotero.ZoteroMCP.Network.detectNetworks({ fresh: true });")
        cls.lan = next((n["address"] for n in own if not n["tunnel"]), None)

    @classmethod
    def tearDownClass(cls):
        net(mode="local", allowOwnNetworks=True, allowPrivate=False, allow="", port=23120)

    def setUp(self):
        evaluate("Zotero.ZoteroMCP.Network.clearBlocks(); return true;")

    def need_lan(self):
        if not self.lan:
            self.skipTest("no non-loopback network interface detected")

    def test_01_local_only_by_default(self):
        evaluate("Zotero.Prefs.clear('zoteromcp.network.mode'); await Zotero.Promise.delay(300); return true;")
        st = status()
        self.assertEqual((st["mode"], st["listening"]), ("local", False))
        self.assertEqual(get("127.0.0.1")[0], "refused")

    def test_02_network_wide_keeps_local_endpoint(self):
        net(mode="network")
        st = status()
        self.assertTrue(st["listening"], st)
        self.assertEqual(st["port"], NET_PORT)
        # Clients configured for this computer keep working on both endpoints
        self.assertEqual(LegacySession().request("ping"), {})
        s = LegacySession(url=f"http://127.0.0.1:{NET_PORT}/zotero-mcp/mcp")
        names = {t["name"] for t in s.request("tools/list")["tools"]}
        self.assertIn("search_items", names)
        self.assertEqual(s.close().status, 204)

    def test_03_own_network_allowed(self):
        self.need_lan()
        net(mode="network", allowOwnNetworks=True, allowPrivate=False, allow="")
        self.assertEqual(get(self.lan)[0], 200)
        st = status()
        self.assertIn(f"http://{self.lan}:{NET_PORT}/zotero-mcp/mcp", st["urls"])

    def test_04_firewall_refuses_and_logs(self):
        self.need_lan()
        net(mode="network", allowOwnNetworks=False, allowPrivate=False, allow="")
        self.assertEqual(get(self.lan)[0], "refused")
        refused = status()["refused"]
        self.assertEqual((refused[0]["ip"], refused[0]["reason"]), (self.lan, "not in the allowed networks"))
        net(allow=f"{self.lan}/32\n10.0.0.0/33 nonsense")
        self.assertEqual(get(self.lan)[0], 200)
        self.assertEqual(status()["invalid_entries"], ["10.0.0.0/33", "nonsense"])
        # This computer itself is always allowed
        self.assertEqual(get("127.0.0.1")[0], 200)

    def test_05_any_host_header_but_no_web_pages(self):
        net(mode="network")
        conn = httpclient.HTTPConnection("127.0.0.1", NET_PORT, timeout=5)
        conn.request("GET", "/zotero-mcp/ping", headers={"Host": "zotero.example.lan", "Authorization": f"Bearer {TOKEN}"})
        self.assertEqual(conn.getresponse().status, 200)
        self.assertEqual(get("127.0.0.1", headers={"Origin": "https://evil.example"})[0], 403)
        self.assertEqual(get("127.0.0.1", token="wrong")[0], 401)
        self.assertEqual(get("127.0.0.1", path="/other")[0], 404)

    def test_06_lockout_after_wrong_tokens(self):
        self.need_lan()
        net(mode="network", allowOwnNetworks=True, allowPrivate=False, allow="")
        for _ in range(10):
            self.assertEqual(get(self.lan, token="guess")[0], 401)
        self.assertEqual(get(self.lan)[0], "refused")  # even with the right token
        self.assertEqual(status()["blocked"][0]["ip"], self.lan)
        evaluate("Zotero.ZoteroMCP.Network.clearBlocks(); return true;")
        self.assertEqual(get(self.lan)[0], 200)
        # This computer is never locked out
        for _ in range(12):
            get("127.0.0.1", token="guess")
        self.assertEqual(get("127.0.0.1")[0], 200)

    def test_07_request_size_limit(self):
        net(mode="network")
        body = {"jsonrpc": "2.0", "id": 1, "method": "ping", "params": {"pad": "x" * (21 * 1024 * 1024)}}
        r = http("POST", f"http://127.0.0.1:{NET_PORT}/zotero-mcp/mcp", body, timeout=30)
        self.assertEqual(r.status, 413)

    def test_08_port_in_use_and_back_to_local(self):
        port = int(BASE.rsplit(":", 1)[1])
        net(mode="network", port=port)
        self.assertIn("Zotero's own local port", status()["error"])
        self.assertFalse(status()["listening"])
        net(port=NET_PORT)
        self.assertTrue(status()["listening"])
        net(mode="local")
        self.assertEqual(get("127.0.0.1")[0], "refused")
        self.assertEqual(http("GET", f"{BASE}/zotero-mcp/ping").status, 200)  # local endpoint unaffected

    def test_09_interface_parsing(self):
        r = evaluate(f"""const N = Zotero.ZoteroMCP.Network;
            const pick = l => l.map(n => [n.interface, n.cidr, n.tunnel]);
            return {{ mac: pick(N.parseIfconfig({json.dumps(MAC_IFCONFIG)})),
                linux: pick(N.parseIpAddr({json.dumps(LINUX_IP)})),
                win: pick(N.parseIpconfig({json.dumps(WINDOWS_IPCONFIG)})) }};""")
        self.assertEqual(r["mac"], [["en0", "192.168.1.0/24", False], ["utun4", "129.27.168.0/21", True]])
        self.assertEqual(r["linux"], [["eth0", "10.1.0.0/16", False], ["tun0", "10.8.0.6/32", True]])
        self.assertEqual(r["win"], [["Ethernet adapter Ethernet", "192.168.178.0/24", False]])

    def test_10_firewall_rules(self):
        net(allowOwnNetworks=False, allowPrivate=True, allow="129.27.168.0/21")
        check = lambda ip: evaluate(f"return Zotero.ZoteroMCP.Network.check({json.dumps(ip)});")
        self.assertTrue(check("10.20.30.40")["allowed"])
        self.assertTrue(check("::ffff:192.168.0.9")["allowed"])
        self.assertTrue(check("129.27.170.12")["allowed"])
        self.assertFalse(check("129.27.176.1")["allowed"])
        self.assertFalse(check("8.8.8.8")["allowed"])
        self.assertEqual(check("127.0.0.1")["reason"], "this computer")
        net(allowPrivate=False, allow="")
        self.assertFalse(check("10.20.30.40")["allowed"])


if __name__ == "__main__":
    unittest.main()
