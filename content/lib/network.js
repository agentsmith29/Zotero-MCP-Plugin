/* global Zotero, ZoteroMCP, ChromeUtils, Components, TextEncoder, setInterval, clearInterval */

// Optional second listener that makes the MCP endpoint reachable from other computers.
// Zotero's own server (port 23119) only listens on 127.0.0.1 and only accepts localhost
// Host headers, so this runs a separate server on all IPv4 interfaces, guarded by a
// firewall: every connection's address is checked before anything is read, and refused
// connections are closed without an answer. Requests then get the same token check and
// MCP handling as the local endpoint. Mode "local" (default) runs no network listener;
// mode "network" adds it, and the local endpoint keeps working either way.
ZoteroMCP.Network = (function () {
	const { classes: Cc, interfaces: Ci, results: Cr } = Components;
	const MAX_BODY = 20 * 1024 * 1024;
	const FAIL_LIMIT = 10;
	const FAIL_WINDOW_MS = 10 * 60 * 1000;
	const BLOCK_MS = 15 * 60 * 1000;
	const LOG_SIZE = 20;

	// Private IPv4 ranges: RFC 1918 plus link-local (direct cable connections)
	const PRIVATE_RANGES = ["10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16", "169.254.0.0/16"];

	let server = null;
	let networks = []; // this computer's IPv4 networks: {interface, address, prefix, cidr, tunnel, range}
	let networksAt = 0;
	let refreshTimer = null;
	let state = { listening: false, port: null, error: null, startedAt: null };
	const failures = new Map(); // ip -> [timestamps]
	const blocked = new Map(); // ip -> until
	let refused = []; // [{ip, reason, count, last}]
	let allowedCount = 0;
	let prefObservers = [];

	// ----------------------------------------------------------------- prefs

	function settings() {
		const mode = ZoteroMCP.Prefs.get("network.mode", "local") === "network" ? "network" : "local";
		return {
			mode,
			enabled: mode === "network",
			port: parseInt(ZoteroMCP.Prefs.get("network.port", 23120)) || 23120,
			allowOwnNetworks: ZoteroMCP.Prefs.get("network.allowOwnNetworks", true) !== false,
			allowPrivate: ZoteroMCP.Prefs.get("network.allowPrivate", false) === true,
			allow: String(ZoteroMCP.Prefs.get("network.allow", "") || "")
		};
	}

	// ------------------------------------------------------------ addresses

	function ipv4ToInt(ip) {
		const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
		if (!m) {
			return null;
		}
		const parts = m.slice(1).map(Number);
		if (parts.some(p => p > 255)) {
			return null;
		}
		return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
	}

	// The peer address as an IPv4 string (IPv4-mapped IPv6 unwrapped), or null
	function normalizeIP(ip) {
		ip = String(ip || "").replace(/^\[|\]$/g, "");
		const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
		if (mapped) {
			ip = mapped[1];
		}
		return ipv4ToInt(ip) === null ? null : ip;
	}

	/**
	 * @param {String} entry - "192.168.1.20" or "192.168.1.0/24"
	 * @return {{base: Number, mask: Number}|null}
	 */
	function parseRange(entry) {
		const m = /^(\d+\.\d+\.\d+\.\d+)(?:\/(\d{1,2}))?$/.exec(String(entry).trim());
		if (!m) {
			return null;
		}
		const base = ipv4ToInt(m[1]);
		const bits = m[2] === undefined ? 32 : parseInt(m[2]);
		if (base === null || bits > 32) {
			return null;
		}
		const mask = bits === 0 ? 0 : (0xFFFFFFFF << (32 - bits)) >>> 0;
		return { base: (base & mask) >>> 0, mask };
	}

	function inRange(ip, range) {
		return ((ipv4ToInt(ip) & range.mask) >>> 0) === range.base;
	}

	/**
	 * The user's own allow list: entries plus the ones that could not be read
	 */
	function parseAllowList(text) {
		const ranges = [];
		const invalid = [];
		for (const entry of String(text || "").split(/[\s,;]+/).filter(Boolean)) {
			const range = parseRange(entry);
			if (range) {
				ranges.push(range);
			}
			else {
				invalid.push(entry);
			}
		}
		return { ranges, invalid };
	}

	/**
	 * Firewall decision for a peer address
	 * @return {{allowed: Boolean, reason: String}}
	 */
	function check(rawIP) {
		const ip = normalizeIP(rawIP);
		if (!ip) {
			return { allowed: false, reason: "not an IPv4 address" };
		}
		if (inRange(ip, parseRange("127.0.0.0/8"))) {
			return { allowed: true, reason: "this computer" };
		}
		const until = blocked.get(ip);
		if (until && until > Date.now()) {
			return { allowed: false, reason: "blocked after repeated wrong tokens" };
		}
		const s = settings();
		if (s.allowOwnNetworks && networks.some(n => !n.tunnel && inRange(ip, n.range))) {
			return { allowed: true, reason: "this computer's network" };
		}
		if (s.allowPrivate && PRIVATE_RANGES.some(r => inRange(ip, parseRange(r)))) {
			return { allowed: true, reason: "private network" };
		}
		if (parseAllowList(s.allow).ranges.some(r => inRange(ip, r))) {
			return { allowed: true, reason: "allow list" };
		}
		return { allowed: false, reason: "not in the allowed networks" };
	}

	function noteRefused(ip, reason) {
		const existing = refused.find(r => r.ip === ip && r.reason === reason);
		if (existing) {
			existing.count++;
			existing.last = new Date().toISOString();
		}
		else {
			refused.unshift({ ip, reason, count: 1, last: new Date().toISOString() });
			refused = refused.slice(0, LOG_SIZE);
		}
		ZoteroMCP.log(`network: refused ${ip} (${reason})`);
	}

	// Repeated wrong tokens from one address block it for a while
	function noteAuthFailure(ip) {
		const now = Date.now();
		const recent = (failures.get(ip) || []).filter(t => now - t < FAIL_WINDOW_MS);
		recent.push(now);
		failures.set(ip, recent);
		if (recent.length >= FAIL_LIMIT && !inRange(ip, parseRange("127.0.0.0/8"))) {
			blocked.set(ip, now + BLOCK_MS);
			failures.delete(ip);
			noteRefused(ip, "blocked after repeated wrong tokens");
		}
	}

	// ------------------------------------------------------------- requests

	function writeResponse(response, status, headers, body) {
		body = body === null || body === undefined ? "" : String(body);
		let head = `HTTP/1.1 ${status} ${ZoteroMCP.Server.statusText(status)}\r\n`;
		const all = Object.assign({}, headers || {}, {
			"Content-Length": String(new TextEncoder().encode(body).length),
			"Connection": "close",
			"X-Zotero-MCP": ZoteroMCP.version || ""
		});
		for (const [name, value] of Object.entries(all)) {
			head += `${name}: ${value}\r\n`;
		}
		const out = Cc["@mozilla.org/intl/converter-output-stream;1"].createInstance(Ci.nsIConverterOutputStream);
		try {
			out.init(response.bodyOutputStream, "UTF-8");
			out.writeString(head + "\r\n" + body);
		}
		finally {
			response.finish();
		}
	}

	function sendResult(response, result) {
		if (Number.isInteger(result)) {
			writeResponse(response, result, {}, "");
			return;
		}
		let [status, headers, body] = result;
		if (typeof headers === "string") {
			headers = { "Content-Type": headers };
		}
		writeResponse(response, status, headers || {}, body);
	}

	function readHeaders(request) {
		const headers = {};
		const names = request.headers;
		while (names.hasMoreElements()) {
			const name = names.getNext().QueryInterface(Ci.nsISupportsString).data;
			headers[name.toLowerCase()] = request.getHeader(name);
		}
		return headers;
	}

	async function handle(request, response) {
		const ip = normalizeIP(response._connection && response._connection.transport && response._connection.transport.host) || "?";
		const headers = readHeaders(request);
		const method = request.method;
		const path = request.path;
		const json = (status, payload) => writeResponse(response, status, { "Content-Type": "application/json" }, JSON.stringify(payload));

		if (path !== ZoteroMCP.Server.MCP_PATH && path !== ZoteroMCP.Server.PING_PATH) {
			json(404, { error: "Not found" });
			return;
		}
		if (!["GET", "POST", "DELETE"].includes(method)) {
			json(405, { error: "Method not allowed" });
			return;
		}
		const length = parseInt(headers["content-length"] || "0") || 0;
		if (length > MAX_BODY) {
			json(413, { error: "Request too large" });
			return;
		}
		let data = null;
		if (method === "POST" || (method === "DELETE" && length)) {
			const type = (headers["content-type"] || "").split(";")[0].trim().toLowerCase();
			if (type !== "application/json") {
				json(415, { error: "Content-Type must be application/json" });
				return;
			}
			const text = length ? Zotero.Server.networkStreamToString(request.bodyInputStream, length) : "";
			try {
				data = text ? JSON.parse(text) : null;
			}
			catch (e) {
				json(400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error: invalid JSON" } });
				return;
			}
		}

		const handler = path === ZoteroMCP.Server.MCP_PATH ? ZoteroMCP.Server.handleMCP : ZoteroMCP.Server.handlePing;
		const result = await handler({ method, headers, data, remoteAddress: ip });
		const status = Number.isInteger(result) ? result : result[0];
		if (status === 401) {
			noteAuthFailure(ip);
		}
		sendResult(response, result);
	}

	// ---------------------------------------------------------------- server

	function start() {
		stop();
		const s = settings();
		state = { listening: false, port: s.port, error: null, startedAt: null };
		if (!s.enabled) {
			return state;
		}
		const zoteroPort = parseInt(Zotero.Prefs.get("httpServer.port"));
		if (s.port === zoteroPort || s.port < 1024 || s.port > 65535) {
			// The OS may let 0.0.0.0 share Zotero's 127.0.0.1 port, splitting the traffic between two servers
			state.error = s.port === zoteroPort
				? `Port ${s.port} is Zotero's own local port; choose another port`
				: `Port ${s.port} is not allowed; use 1024 to 65535`;
			return state;
		}
		try {
			const { HttpServer } = ChromeUtils.importESModule("chrome://remote/content/server/httpd.sys.mjs");
			const instance = new HttpServer();
			// Clients reach this computer by any of its addresses or names; the token, not the Host header, guards it
			instance.identity.has = () => true;
			instance.identity.getScheme = () => "http";
			// The firewall: decide on the peer address before any byte of the request is read
			const accept = instance.onSocketAccepted.bind(instance);
			instance.onSocketAccepted = (socket, transport) => {
				const verdict = check(transport.host);
				if (!verdict.allowed) {
					noteRefused(normalizeIP(transport.host) || String(transport.host), verdict.reason);
					try {
						transport.close(Cr.NS_BINDING_ABORTED);
					}
					catch (e) {
						// Already closed
					}
					return;
				}
				allowedCount++;
				accept(socket, transport);
			};
			instance.registerPrefixHandler("/", (request, response) => {
				response.seizePower();
				handle(request, response).catch((e) => {
					ZoteroMCP.logError(e);
					try {
						writeResponse(response, 500, { "Content-Type": "application/json" }, JSON.stringify({ error: "Internal error" }));
					}
					catch (e2) {
						// Response already finished
					}
				});
			});
			instance._start(s.port, "0.0.0.0");
			server = instance;
			detectNetworks({ fresh: true }).catch(e => ZoteroMCP.logError(e));
			refreshTimer = setInterval(() => detectNetworks({ fresh: true }).catch(() => {}), 60 * 1000);
			state.listening = true;
			state.startedAt = new Date().toISOString();
			ZoteroMCP.log(`network: listening on 0.0.0.0:${s.port}`);
		}
		catch (e) {
			state.error = /ADDRESS_IN_USE/.test(String(e)) || (e && e.result === Cr.NS_ERROR_SOCKET_ADDRESS_IN_USE)
				? `Port ${s.port} is already in use; choose another port`
				: String(e && e.message || e);
			ZoteroMCP.logError(e);
		}
		return state;
	}

	function stop() {
		if (refreshTimer) {
			clearInterval(refreshTimer);
			refreshTimer = null;
		}
		if (server) {
			try {
				server.stop(() => {});
			}
			catch (e) {
				ZoteroMCP.logError(e);
			}
			server = null;
		}
		state.listening = false;
	}

	// ------------------------------------------------------ own networks

	function prefixFromMask(mask) {
		let n = /^0x[0-9a-f]+$/i.test(mask) ? parseInt(mask, 16) >>> 0 : ipv4ToInt(mask);
		if (n === null || isNaN(n)) {
			return null;
		}
		let bits = 0;
		while (n & 0x80000000) {
			bits++;
			n = (n << 1) >>> 0;
		}
		return bits;
	}

	function entry(iface, address, prefix, tunnel) {
		if (!normalizeIP(address) || address.startsWith("127.") || prefix === null || prefix === undefined) {
			return null;
		}
		const range = parseRange(`${address}/${prefix}`);
		const base = range.base;
		const cidr = `${[base >>> 24, (base >> 16) & 255, (base >> 8) & 255, base & 255].join(".")}/${prefix}`;
		return { interface: iface, address, prefix, cidr, tunnel: !!tunnel, range };
	}

	// ifconfig (macOS, BSD, older Linux): blocks per interface with flags and inet lines
	function parseIfconfig(text) {
		const found = [];
		let iface = null;
		let pointToPoint = false;
		for (const line of text.split("\n")) {
			const head = /^(\S+?):?\s+flags=\S*<([^>]*)>/.exec(line);
			if (head) {
				iface = head[1];
				pointToPoint = /POINTOPOINT/.test(head[2]) || /^(utun|tun|ppp|wg|ipsec|gif|tap)/.test(iface);
				continue;
			}
			const inet = /\binet (?:addr:)?(\d+\.\d+\.\d+\.\d+)(.*)$/.exec(line);
			if (inet && iface) {
				const mask = /(?:netmask|Mask:)\s*(0x[0-9a-f]+|\d+\.\d+\.\d+\.\d+)/i.exec(inet[2]);
				const e = entry(iface, inet[1], mask ? prefixFromMask(mask[1]) : 32, pointToPoint || /-->|P-t-P/.test(inet[2]));
				if (e) {
					found.push(e);
				}
			}
		}
		return found;
	}

	// ip -o -4 addr show (Linux)
	function parseIpAddr(text) {
		const found = [];
		for (const line of text.split("\n")) {
			const m = /^\d+:\s+(\S+)\s+inet\s+(\d+\.\d+\.\d+\.\d+)(?:\s+peer\s+\S+)?\/(\d+)/.exec(line);
			if (m) {
				const e = entry(m[1], m[2], parseInt(m[3]), / peer /.test(line) || /^(tun|ppp|wg|tap)/.test(m[1]));
				if (e) {
					found.push(e);
				}
			}
		}
		return found;
	}

	// ipconfig (Windows)
	function parseIpconfig(text) {
		const found = [];
		let iface = null;
		let address = null;
		for (const line of text.split(/\r?\n/)) {
			if (/^\S.*:\s*$/.test(line)) {
				iface = line.replace(/:\s*$/, "").trim();
				continue;
			}
			const a = /IPv4[^:]*:\s*(\d+\.\d+\.\d+\.\d+)/.exec(line);
			if (a) {
				address = a[1];
				continue;
			}
			const mask = /(?:Subnet Mask|Subnetzmaske)[^:]*:\s*(\d+\.\d+\.\d+\.\d+)/i.exec(line);
			if (mask && address) {
				const e = entry(iface, address, prefixFromMask(mask[1]), /vpn|tunnel|wireguard|tap/i.test(iface || ""));
				if (e) {
					found.push(e);
				}
				address = null;
			}
		}
		return found;
	}

	async function run(command, args) {
		const { Subprocess } = ChromeUtils.importESModule("resource://gre/modules/Subprocess.sys.mjs");
		const proc = await Subprocess.call({ command, arguments: args, stdout: "pipe", stderr: "pipe" });
		let out = "";
		let chunk;
		while ((chunk = await proc.stdout.readString())) {
			out += chunk;
		}
		await proc.wait();
		return out;
	}

	/**
	 * This computer's IPv4 networks, from the system's interface list (cached for a minute)
	 */
	async function detectNetworks({ fresh = false } = {}) {
		if (!fresh && networksAt && Date.now() - networksAt < 60 * 1000) {
			return networks;
		}
		const attempts = Zotero.isWin
			? [["C:\\Windows\\System32\\ipconfig.exe", [], parseIpconfig]]
			: [
				["/sbin/ip", ["-o", "-4", "addr", "show"], parseIpAddr],
				["/usr/sbin/ip", ["-o", "-4", "addr", "show"], parseIpAddr],
				["/bin/ip", ["-o", "-4", "addr", "show"], parseIpAddr],
				["/sbin/ifconfig", [], parseIfconfig],
				["/usr/sbin/ifconfig", [], parseIfconfig]
			];
		for (const [command, args, parse] of attempts) {
			try {
				const found = parse(await run(command, args));
				if (found.length) {
					networks = found;
					networksAt = Date.now();
					return networks;
				}
			}
			catch (e) {
				// Command not available here; try the next
			}
		}
		networksAt = Date.now();
		return networks;
	}

	async function status() {
		const s = settings();
		const own = await detectNetworks();
		const path = ZoteroMCP.Server.MCP_PATH;
		const urls = state.listening
			? own.slice().sort((a, b) => a.tunnel - b.tunnel).map(n => `http://${n.address}:${s.port}${path}`)
			: [];
		const now = Date.now();
		return {
			mode: s.mode,
			local_endpoint: ZoteroMCP.Server.url,
			listening: state.listening,
			port: s.port,
			error: state.error,
			allow_private: s.allowPrivate,
			private_ranges: PRIVATE_RANGES,
			allow_list: parseAllowList(s.allow).ranges.length,
			invalid_entries: parseAllowList(s.allow).invalid,
			urls,
			allow_own_networks: s.allowOwnNetworks,
			this_computer: own.map(n => ({
				interface: n.interface,
				address: n.address,
				network: n.cidr,
				tunnel: n.tunnel,
				private: PRIVATE_RANGES.some(r => inRange(n.address, parseRange(r)))
			})),
			accepted_connections: allowedCount,
			refused: refused.slice(),
			blocked: [...blocked].filter(([, until]) => until > now).map(([ip, until]) => ({ ip, until: new Date(until).toISOString() }))
		};
	}

	function clearBlocks() {
		blocked.clear();
		failures.clear();
		refused = [];
	}

	function init() {
		for (const name of ["network.mode", "network.port"]) {
			prefObservers.push(Zotero.Prefs.registerObserver(ZoteroMCP.PREF_PREFIX + name, () => start()));
		}
		start();
	}

	function shutdown() {
		for (const symbol of prefObservers) {
			Zotero.Prefs.unregisterObserver(symbol);
		}
		prefObservers = [];
		stop();
	}

	return {
		init, shutdown, start, stop, status, check, parseAllowList, clearBlocks, detectNetworks,
		parseIfconfig, parseIpAddr, parseIpconfig, PRIVATE_RANGES
	};
})();
