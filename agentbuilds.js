'use strict';

// Agent builds: the pinned release manifest, the verified download cache, a local copy of each new agent
// release and the catalog administrators choose server defaults from. Agent architecture definitions stay in
// agenttypes.js so new agents can be added there.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const net = require('net');
const http = require('http');
const https = require('https');
const tls = require('tls');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');
const { Reader, ZipReader } = require('@zip.js/zip.js');

// HTTPS downloads and GitHub API access with private-address guards
const httpsDownloads = (function () {
    const blocked = new net.BlockList();
    for (const [address, prefix] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3]]) {
        blocked.addSubnet(address, prefix, 'ipv4');
        blocked.addSubnet('64:ff9b::' + address, 96 + prefix, 'ipv6');
    }
    const global6 = new net.BlockList();
    global6.addSubnet('2000::', 3, 'ipv6');
    // DNS64 on IPv6-only networks answers with the IPv4 address inside the NAT64 well-known prefix. Those count
    // as public when the IPv4 address does, which the blocked list above checks.
    global6.addSubnet('64:ff9b::', 96, 'ipv6');
    for (const [address, prefix] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]]) blocked.addSubnet(address, prefix, 'ipv6');
    function publicAddress(address) {
        const family = net.isIP(address);
        return family === 4 ? !blocked.check(address, 'ipv4') : family === 6 && global6.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
    }
    function parseUrl(value) {
        if (typeof value !== 'string' || value.length > 4096) throw new Error('Enter a public HTTPS download URL.');
        let url;
        try { url = new URL(value); } catch (ex) { throw new Error('Enter a public HTTPS download URL.'); }
        if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443')) throw new Error('Use HTTPS on port 443 without a username, password or fragment.');
        const host = url.hostname.replace(/^\[|\]$/g, '');
        if (net.isIP(host) && !publicAddress(host)) throw new Error('Downloads from private or reserved addresses are not allowed.');
        return url;
    }
    function sourceUrl(value) {
        const url = parseUrl(value);
        url.search = '';
        return url.href;
    }
    function createClient(transport = https, lookup = dns.lookup, proxy = process.env.HTTPS_PROXY || process.env.HTTP_PROXY || process.env.https_proxy || process.env.http_proxy) {
        // A forward proxy, from npmProxy in config.json or from the environment, carries each request through a
        // CONNECT tunnel. The proxy resolves the host itself, so the address checks on DNS answers do not apply behind it.
        function tunnel(options, callback) {
            let target;
            try { target = new URL(proxy); } catch (ex) { return callback(new Error('The proxy URL is not valid.')); }
            const host = options.hostname || options.host, authority = (net.isIPv6(host) ? '[' + host + ']' : host) + ':' + options.port, headers = { Host: authority };
            if (target.username) headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(decodeURIComponent(target.username) + ':' + decodeURIComponent(target.password)).toString('base64');
            const secure = target.protocol === 'https:';
            const request = (secure ? https : http).request({ host: target.hostname.replace(/^\[|\]$/g, ''), port: target.port || (secure ? 443 : 80), method: 'CONNECT', path: authority, headers, agent: false, timeout: 10000 });
            request.on('connect', (res, socket) => {
                if (res.statusCode !== 200) { socket.destroy(); return callback(new Error('The proxy refused the connection (HTTP ' + res.statusCode + ').')); }
                callback(null, tls.connect({ socket, host, servername: net.isIP(host) ? undefined : host }));
            });
            request.on('timeout', () => request.destroy(new Error('The proxy timed out.')));
            request.on('error', err => callback(new Error(/proxy/.test(err.message) ? err.message : 'Unable to reach the proxy' + (/^[A-Z0-9_]+$/.test(err.code) ? ' (' + err.code + ')' : '') + '.')));
            request.end();
        }
        async function response(value, options, redirects = 0, authenticated = true) {
            const url = parseUrl(value), hostname = url.hostname.replace(/^\[|\]$/g, '');
            const headers = { 'User-Agent': 'MeshCentral-AgentBuilds', Accept: options.json ? 'application/vnd.github+json' : 'application/octet-stream', 'Accept-Encoding': 'identity' };
            if (url.hostname === 'api.github.com') {
                headers['X-GitHub-Api-Version'] = '2022-11-28';
                if (/\/actions\/artifacts\/\d+\/zip$/.test(url.pathname)) headers.Accept = 'application/vnd.github+json';
                if (options.token && authenticated) headers.Authorization = 'Bearer ' + options.token;
                if (options.etag) headers['If-None-Match'] = options.etag;
            }
            const res = await new Promise((resolve, reject) => {
                let timer, connecting;
                const request = transport.get(url, { headers, agent: proxy ? undefined : false, createConnection: proxy ? tunnel : undefined, defaultPort: 443, signal: options.signal, lookup: function (host, settings, callback) {
                    lookup(host, { all: true, verbatim: true }, (err, addresses) => {
                        if (err || !addresses || !addresses.length) return callback(new Error('Unable to resolve the download host.'));
                        if (addresses.some(x => !publicAddress(x.address))) return callback(new Error('Downloads from private or reserved addresses are not allowed.'));
                        // Return the checked addresses to the socket so a second lookup cannot change the destination. All
                        // of them, so a host without IPv4 still reaches a DNS64 address after the IPv4 one fails.
                        callback(null, settings.all ? addresses : addresses[0].address, addresses[0].family);
                    });
                } }, res => { clearTimeout(timer); clearTimeout(connecting); resolve(res); });
                timer = setTimeout(() => request.destroy(new Error('Download timed out.')), 20000);
                // A firewall that drops packets leaves the connection pending rather than refusing it, so connecting
                // gets less time than a slow response.
                connecting = setTimeout(() => request.destroy(new Error('Connection timed out.')), 10000);
                request.once('socket', socket => socket.once('secureConnect', () => clearTimeout(connecting)));
                request.setTimeout(20000, () => request.destroy(new Error('Download timed out.')));
                request.on('error', err => {
                    clearTimeout(timer); clearTimeout(connecting);
                    if (err.name === 'AbortError') return reject(Object.assign(new Error('Download cancelled or timed out.'), { name: 'AbortError' }));
                    // Nothing came back, so other downloads from this host will fail the same way.
                    const code = /^[A-Z0-9_]+$/.test(err.code) ? ' (' + err.code + ')' : '';
                    reject(Object.assign(new Error(/private or reserved|resolve the download|timed out|proxy/.test(err.message) ? err.message : 'Unable to download from this host' + code + '.'), { unreachable: true }));
                });
            });
            if ([301, 302, 303, 307, 308].includes(res.statusCode)) {
                res.destroy();
                if (redirects >= 5 || options.json) throw new Error('Too many redirects or an unexpected API redirect.');
                const next = parseUrl(new URL(res.headers.location || '', url).href);
                return response(next.href, options, redirects + 1, authenticated && next.origin === url.origin);
            }
            if (res.statusCode === 304 && options.conditional) {
                res.destroy();
                return { res, url: sourceUrl(url.href) };
            }
            if (res.statusCode !== 200) {
                res.destroy();
                if (options.conditional && (res.statusCode === 403 || res.statusCode === 429)) {
                    const error = new Error('GitHub denied the release check or its rate limit was reached. The next check has been delayed.');
                    error.retryAt = Math.min(Date.now() + 7 * 86400000, Math.max(Date.now() + 3600000, (Number(res.headers['x-ratelimit-reset']) || 0) * 1000, Date.now() + (Number(res.headers['retry-after']) || 0) * 1000));
                    throw error;
                }
                let message = 'Download failed (HTTP ' + res.statusCode + ').';
                if (res.statusCode === 401 || res.statusCode === 403) message = 'Download denied or API rate limit reached. Check the GitHub token and repository read permissions.';
                if (res.statusCode === 404) message = 'File or GitHub resource not found, or the token cannot access it.';
                if (res.statusCode === 410) message = 'This GitHub artifact has expired. Select a newer build.';
                const error = new Error(message);
                error.statusCode = res.statusCode;
                throw error;
            }
            if ((res.headers['content-encoding'] && res.headers['content-encoding'] !== 'identity') || Number(res.headers['content-length']) > options.limit) {
                res.destroy(); throw new Error('Download exceeds the size limit or uses unsupported HTTP compression.');
            }
            return { res, url: sourceUrl(url.href) };
        }
        async function download(url, filename, options) {
            const { res, url: finalUrl } = await response(url, options), hash = crypto.createHash('sha256');
            let size = 0;
            const meter = new Transform({ transform(chunk, encoding, callback) {
                size += chunk.length;
                if (size > options.limit) return callback(new Error('Download exceeds the size limit.'));
                hash.update(chunk);
                if (options.progress) options.progress(size, Number(res.headers['content-length']) || null);
                callback(null, chunk);
            } });
            await pipeline(res, meter, fs.createWriteStream(filename, { flags: 'wx', mode: 0o600 }), { signal: options.signal });
            const sha256 = hash.digest('hex');
            if (options.sha256 && sha256 !== options.sha256) throw new Error('The downloaded SHA256 does not match the expected digest.');
            return { url: sourceUrl(url), finalUrl, size, sha256, digestVerified: !!options.sha256 };
        }
        async function readJsonBody(res) {
            const chunks = []; let length = 0;
            try {
                for await (const chunk of res) {
                    length += chunk.length;
                    if (length > 4 * 1024 * 1024) throw new Error('GitHub response exceeds the size limit.');
                    chunks.push(chunk);
                }
                return JSON.parse(Buffer.concat(chunks).toString('utf8'));
            } catch (ex) { res.destroy(); throw new Error('Unable to read the GitHub response.'); }
        }
        async function getJson(url, token, signal) {
            const { res } = await response(url, { json: true, token, signal, limit: 4 * 1024 * 1024 });
            return readJsonBody(res);
        }
        async function getJsonIfChanged(url, etag, signal) {
            const { res } = await response(url, { json: true, conditional: true, etag, signal, limit: 4 * 1024 * 1024 });
            return { unchanged: res.statusCode === 304, etag: res.headers.etag, data: res.statusCode === 304 ? null : await readJsonBody(res) };
        }
        return { download, getJson, getJsonIfChanged };
    }
    return { publicAddress, parseUrl, sourceUrl, createClient };
})();

// Release folders: one per tag under meshcentral-data/agentbuilds, with a SHA256SUMS listing every verified file
const releaseFolder = (function () {
    const writes = new Map();
    function hashes(filename) {
        return new Promise((resolve, reject) => {
            const sha256 = crypto.createHash('sha256'), sha384 = crypto.createHash('sha384');
            let size = 0;
            fs.createReadStream(filename).on('data', chunk => { size += chunk.length; sha256.update(chunk); sha384.update(chunk); })
                .on('error', reject).on('end', () => resolve({ size, sha256: sha256.digest('hex'), sha384: sha384.digest('hex') }));
        });
    }
    async function directory(filename) {
        await fs.promises.mkdir(filename, { recursive: true, mode: 0o700 });
        if (!(await fs.promises.lstat(filename)).isDirectory()) throw new Error('Invalid agent release folder.');
    }
    async function sums(folder) {
        const result = new Map();
        let text;
        try { text = await fs.promises.readFile(path.join(folder, 'SHA256SUMS'), 'utf8'); } catch (ex) { if (ex.code === 'ENOENT') return result; throw ex; }
        for (const line of text.split('\n')) {
            const match = /^([a-f0-9]{64}) [ *](\S+)$/.exec(line.trim());
            if (match) result.set(match[2], match[1]);
        }
        return result;
    }
    // Downloads run a few at a time, so updates to one folder's listing are queued behind each other.
    function record(folder, filename, sha256) {
        const previous = writes.get(folder) || Promise.resolve();
        const task = previous.catch(() => {}).then(async function () {
            const entries = await sums(folder);
            entries.set(filename, sha256);
            const temp = path.join(folder, '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
            await fs.promises.writeFile(temp, Array.from(entries, ([name, hash]) => hash + '  ' + name + '\n').join(''), { flag: 'wx', mode: 0o600 });
            await fs.promises.rename(temp, path.join(folder, 'SHA256SUMS'));
        });
        writes.set(folder, task);
        return task.finally(() => { if (writes.get(folder) === task) writes.delete(folder); });
    }
    // Free space on the volume holding the folder, or null when the runtime cannot say.
    async function freeSpace(folder) {
        if (typeof fs.promises.statfs !== 'function') return null;
        const stat = await fs.promises.statfs(folder);
        return Number(stat.bavail) * Number(stat.bsize);
    }
    function reserve(settings) {
        const mib = Number.isInteger(settings.minfreespacemib) && settings.minfreespacemib >= 0 && settings.minfreespacemib <= 1048576 ? settings.minfreespacemib : 256;
        return mib * 1048576;
    }
    async function ensureSpace(folder, bytes, reserved, probe) {
        const free = await (probe || freeSpace)(folder);
        const mib = value => Math.ceil(value / 1048576);
        if (free != null && free < bytes + reserved) throw new Error('Not enough free disk space: ' + mib(bytes) + ' MiB to download, ' + mib(free) + ' MiB free, ' + mib(reserved) + ' MiB kept in reserve.');
    }
    return { hashes, directory, sums, record, freeSpace, reserve, ensureSpace };
})();

// Scheduled GitHub release checks, and a local copy of each new release for administrators to try
function CreateAgentReleaseUpdates(settings, client, entries, options = {}) {
    const hours = Number.isInteger(settings.checkintervalhours) && settings.checkintervalhours >= 0 && settings.checkintervalhours <= 168 ? settings.checkintervalhours : 24;
    const enabled = settings.enabled !== false;
    const fetching = (settings.fetchreleases !== false) && (typeof options.root === 'string');
    const prereleases = settings.includeprereleases === true;
    const keep = Number.isInteger(settings.keepreleases) && settings.keepreleases >= 0 && settings.keepreleases <= 100 ? settings.keepreleases : 3;
    const names = options.names || new Set(), pinned = options.pinned || new Set(), log = options.log || function () { }, reserved = releaseFolder.reserve(settings);
    const repositories = new Map();
    for (const file of entries) {
        if (!repositories.has(file.repository)) repositories.set(file.repository, { repository: file.repository, tags: new Set(), files: new Set(), fetched: new Set(), failures: 0, nextCheck: 0 });
        const repository = repositories.get(file.repository);
        repository.tags.add(file.tag); repository.files.add(file.filename);
    }
    let pending = null, timer = null, stopped = false;

    function version(tag) {
        const match = /^v?(\d{1,6})\.(\d{1,6})\.(\d{1,6})$/.exec(tag);
        return match ? match.slice(1).map(Number) : null;
    }
    function compare(a, b) {
        for (let i = 0; i < 3; i++) { if (a[i] !== b[i]) return a[i] - b[i]; }
        return 0;
    }
    function safeName(value) { return typeof value === 'string' && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value); }
    function latest(releases, repository) {
        if (!Array.isArray(releases)) throw new Error('Invalid GitHub release response.');
        // Releases from before the fixed asset names, such as the versioned-only Android APKs, carry none of these files.
        const candidates = releases.filter(release => release && !release.draft && !release.prerelease && version(release.tag_name) &&
            Array.isArray(release.assets) && release.assets.some(asset => asset && asset.size > 0 && repository.files.has(asset.name)));
        candidates.sort((a, b) => compare(version(b.tag_name), version(a.tag_name)));
        if (!candidates.length) return null;
        const release = candidates[0], tag = release.tag_name;
        const files = release.assets.filter(asset => asset && safeName(asset.name) && asset.size > 0).map(asset => asset.name);
        const current = Array.from(repository.tags).map(version).filter(Boolean);
        return { tag, sourceUrl: 'https://github.com/' + repository.repository + '/releases/tag/' + encodeURIComponent(tag),
            publishedAt: release.published_at, availableFiles: Array.from(repository.files).filter(name => files.includes(name)),
            updateAvailable: !current.length || current.some(value => compare(version(tag), value) > 0) };
    }
    // Releases worth a local copy: published, carrying at least one agent file under its served name, and not
    // already pinned as a default. Only the newest few, so a fresh server does not fetch years of history.
    function candidates(releases, repository) {
        if (!Array.isArray(releases)) return [];
        return releases.filter(release => release && !release.draft && (prereleases || !release.prerelease) && safeName(release.tag_name) && !repository.tags.has(release.tag_name) &&
            Array.isArray(release.assets) && release.assets.some(asset => asset && asset.size > 0 && names.has(asset.name)))
            .sort((a, b) => (Date.parse(b.published_at) || 0) - (Date.parse(a.published_at) || 0)).slice(0, keep || undefined);
    }
    // Copies that are no longer among the newest for any repository are removed. Pinned defaults are never
    // touched, nor a copy serving as a server default, nor a folder without a listing, which is not ours.
    // Nothing is removed until every repository has answered, or a repository that is down would lose its copies.
    async function prune() {
        if (!keep) return;
        const wanted = new Set(options.inUse ? options.inUse() : []);
        for (const repository of repositories.values()) {
            if (!repository.releases) return;
            for (const release of candidates(repository.releases, repository)) wanted.add(release.tag_name);
        }
        let entries;
        try { entries = await fs.promises.readdir(options.root, { withFileTypes: true }); } catch (ex) { return; }
        for (const entry of entries) {
            if (!entry.isDirectory() || !safeName(entry.name) || pinned.has(entry.name) || wanted.has(entry.name)) continue;
            const listing = await fs.promises.lstat(path.join(options.root, entry.name, 'SHA256SUMS')).catch(() => null);
            if (!listing || !listing.isFile()) continue;
            await fs.promises.rm(path.join(options.root, entry.name), { recursive: true, force: true });
            log('Agent release ' + entry.name + ' removed, keeping the newest ' + keep + ' releases');
        }
    }
    // A file counts as present once it matches its SHA256SUMS line, so an interrupted copy keeps what it has
    // and fetches the rest. Returns the folder when anything was downloaded.
    async function pickup(repository, release, signal) {
        const target = path.join(options.root, release.tag_name);
        const listed = await releaseFolder.sums(target), missing = [];
        for (const asset of release.assets) {
            if (!asset || !names.has(asset.name) || !(asset.size > 0) || (asset.size > 128 * 1024 * 1024)) continue;
            const digest = (typeof asset.digest === 'string' && /^sha256:[a-f0-9]{64}$/.test(asset.digest)) ? asset.digest.slice(7) : undefined;
            const info = listed.has(asset.name) ? await releaseFolder.hashes(path.join(target, asset.name)).catch(() => null) : null;
            if (info && (info.size === asset.size) && (info.sha256 === listed.get(asset.name)) && (!digest || info.sha256 === digest)) continue;
            missing.push({ asset, digest });
        }
        if (!missing.length) return false;
        await releaseFolder.directory(target);
        await releaseFolder.ensureSpace(target, missing.reduce((total, item) => total + item.asset.size, 0), reserved, options.freeSpace);
        for (const { asset, digest } of missing) {
            const filename = path.join(target, asset.name);
            const temp = path.join(target, '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
            try {
                await client.download('https://github.com/' + repository.repository + '/releases/download/' + encodeURIComponent(release.tag_name) + '/' + encodeURIComponent(asset.name), temp, { limit: asset.size, signal, sha256: digest });
                const fetched = await releaseFolder.hashes(temp);
                if (fetched.size !== asset.size) throw new Error(asset.name + ': the downloaded size does not match the release.');
                await fs.promises.chmod(temp, 0o600);
                await fs.promises.rename(temp, filename);
                await releaseFolder.record(target, asset.name, fetched.sha256);
            } finally { await fs.promises.unlink(temp).catch(() => {}); }
        }
        return target;
    }
    // What the last check said about a tag, for the catalog's release folders.
    function release(tag) {
        for (const repository of repositories.values()) {
            const found = Array.isArray(repository.releases) && repository.releases.find(item => item && !item.draft && (item.tag_name === tag));
            if (found) return { repository: repository.repository, sourceUrl: 'https://github.com/' + repository.repository + '/releases/tag/' + encodeURIComponent(tag), prerelease: found.prerelease === true, publishedAt: found.published_at };
        }
        return null;
    }
    function status() {
        return { enabled, intervalHours: hours, fetching, prereleases, checking: !!pending, repositories: Array.from(repositories.values(), item => ({
            repository: item.repository, tags: Array.from(item.tags), latest: item.latest || null, fetched: Array.from(item.fetched),
            lastCheck: item.lastCheck, lastSuccess: item.lastSuccess, nextCheck: item.nextCheck, error: item.error || item.copyError || null
        })) };
    }
    function schedule() {
        if (timer) clearTimeout(timer);
        timer = null;
        if (stopped || !enabled || !hours || !repositories.size) return;
        const next = Math.min(...Array.from(repositories.values(), item => item.nextCheck));
        timer = setTimeout(() => { check(false).catch(() => {}); }, Math.max(1000, next - Date.now()));
        timer.unref();
    }
    function check(manual) {
        if (pending) return pending;
        if (!enabled || stopped) return Promise.resolve();
        pending = (async function () {
            const controller = new AbortController(), deadline = setTimeout(() => controller.abort(), 120000);
            try {
                for (const repository of repositories.values()) {
                    if (repository.retryAt > Date.now() || (repository.lastCheck && Date.now() - repository.lastCheck < 60000) || (!manual && repository.nextCheck > Date.now())) continue;
                    repository.lastCheck = Date.now();
                    try {
                        const response = await client.getJsonIfChanged('https://api.github.com/repos/' + repository.repository + '/releases?per_page=100', repository.etag, controller.signal);
                        if (!response.unchanged) { repository.latest = latest(response.data, repository); repository.releases = response.data; }
                        repository.etag = response.etag || repository.etag;
                        repository.lastSuccess = Date.now(); repository.error = null; repository.failures = 0;
                    } catch (ex) {
                        repository.error = ex.message; repository.failures++;
                        repository.retryAt = ex.retryAt || 0;
                    }
                    const delay = repository.failures ? Math.min(24 * 3600000, 3600000 * Math.pow(2, Math.min(5, repository.failures - 1))) : (hours || 24) * 3600000;
                    repository.nextCheck = Math.max(repository.retryAt || 0, Date.now() + delay + Math.floor(Math.random() * 300000));
                }
            } finally { clearTimeout(deadline); }
            if (!fetching) return;
            // Copies get their own deadline: a release is tens of megabytes and the API check above is not.
            const copies = new AbortController(), limit = setTimeout(() => copies.abort(), 600000);
            try {
                for (const repository of repositories.values()) {
                    // A copy that failed last time is retried from the cached release list, so its error clears on success.
                    repository.copyError = null;
                    for (const release of candidates(repository.releases, repository)) {
                        if (repository.fetched.has(release.tag_name)) continue;
                        try {
                            const target = await pickup(repository, release, copies.signal);
                            repository.fetched.add(release.tag_name);
                            if (target) log('Agent release ' + repository.repository + ' ' + release.tag_name + ' downloaded to ' + target);
                        } catch (ex) { repository.copyError = release.tag_name + ': ' + ex.message; }
                    }
                }
                await prune().catch(ex => log('Unable to remove old agent release copies: ' + ex.message));
            } finally { clearTimeout(limit); }
        })().finally(() => { pending = null; schedule(); });
        return pending;
    }
    function start() {
        if (timer || stopped) return;
        for (const repository of repositories.values()) repository.nextCheck = Date.now() + 30000 + Math.floor(Math.random() * 120000);
        schedule();
    }
    function stop() { stopped = true; if (timer) clearTimeout(timer); timer = null; }
    return { start, stop, check, status, release };
}

// Default agent release downloads
function CreateAgentDefaults(parent, options = {}) {
    const root = path.join(parent.datapath, 'agentbuilds');
    const bundled = options.directory || path.join(__dirname, 'agents');
    // npmProxy comes ahead of the environment, as it does for npm and the time stamp server.
    const npmProxy = (parent.args && (typeof parent.args.npmproxy == 'string') && parent.args.npmproxy) ? parent.args.npmproxy : undefined;
    const client = options.client || httpsDownloads.createClient(undefined, undefined, npmProxy), log = options.log || (message => console.log(message));
    const settings = (parent.config.settings || {}).agentdownloads || {};
    const names = new Set(Object.values(parent.meshAgentsArchitectureNumbers).map(x => x.localname));
    for (const name of ['MeshCentralRouter.exe', 'MeshCentralRouter.dmg', 'MeshCentralAssistant.exe']) names.add(name);
    const ready = new Map(), entries = new Map(), rejected = new Set();
    const mismatch = 'The release file does not match its expected size and SHA384.';
    let busy = null, errors = [], loaded = false, activating = null, updates = null, activePaths = null, announced = false, retryTimer = null, retries = 0;

    function regular(filename) {
        try { return fs.lstatSync(filename).isFile(); } catch (ex) { return false; }
    }
    // Where a name resolves right now: a verified release file, else a local or bundled file for names
    // outside the manifest. Nothing outside the manifest stands in for a release file that is not ready.
    function current(name) {
        if (ready.has(name)) return ready.get(name);
        if (entries.has(name)) return null;
        const local = path.join(root, name);
        if (regular(local)) return local;
        const original = path.join(bundled, name);
        return regular(original) ? original : null;
    }
    function sourcePath(name) {
        if (!names.has(name)) return null;
        return activePaths ? activePaths.get(name) : current(name);
    }
    function changed() {
        return Array.from(names).some(name => activePaths.get(name) !== current(name));
    }
    // Swap in what changed since the paths were frozen. The server calls this at the start of an
    // activation pass so signing and the table rebuild see the same files.
    function activate() {
        if (!activePaths || !changed()) return false;
        activePaths = new Map(Array.from(names, name => [name, current(name)]));
        return true;
    }
    function notify() {
        if (typeof parent.activateAgentDefaults !== 'function') { activate(); return; }
        const task = new Promise(resolve => parent.activateAgentDefaults(resolve)).catch(() => {}).finally(() => { if (activating === task) activating = null; });
        activating = task;
    }
    function validate(manifest) {
        if (!manifest || manifest.schemaVersion !== 1 || !Array.isArray(manifest.releases) || manifest.releases.length > 32) throw new Error('Invalid default agent release manifest.');
        const files = new Map(), skipped = new Set();
        for (const release of manifest.releases) {
            if (!release || typeof release.repository !== 'string' || !/^[a-zA-Z0-9_.-]+\/[a-zA-Z0-9_.-]+$/.test(release.repository) ||
                typeof release.tag !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(release.tag) ||
                !Array.isArray(release.files) || !release.files.length) throw new Error('Specify a repository, release tag and files for each default release.');
            const base = 'https://github.com/' + release.repository + '/releases/';
            for (const file of release.files) {
                if (!file || typeof file.filename !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(file.filename)) throw new Error('Invalid default release file name in ' + release.tag + '.');
                // Newer releases can carry agent types this server does not know. Nothing would serve them, so they
                // are left out instead of failing the whole manifest.
                if (!names.has(file.filename)) { skipped.add(file.filename); continue; }
                if (files.has(file.filename)) throw new Error(file.filename + ' is listed more than once in the default releases.');
                if (typeof file.asset !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(file.asset) ||
                    !Number.isSafeInteger(file.size) || file.size <= 0 || file.size > 128 * 1024 * 1024 ||
                    typeof file.sha384 !== 'string' || !/^[a-f0-9]{96}$/.test(file.sha384)) throw new Error('Invalid asset, size or SHA384 for default release file ' + file.filename + '.');
                files.set(file.filename, {
                    filename: file.filename, asset: file.asset, size: file.size, sha384: file.sha384,
                    repository: release.repository, tag: release.tag, sourceUrl: base + 'tag/' + encodeURIComponent(release.tag),
                    url: base + 'download/' + encodeURIComponent(release.tag) + '/' + encodeURIComponent(file.asset), status: 'Not checked'
                });
            }
        }
        if (!files.size) throw new Error('The default releases list no agent files this server uses.');
        if (skipped.size) log('Ignoring ' + Array.from(skipped).join(', ') + ' in the default agent releases: no agent type on this server uses ' + (skipped.size === 1 ? 'that file name.' : 'those file names.'));
        return files;
    }
    async function read(filename) {
        try {
            const stat = await fs.promises.lstat(filename);
            if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid default agent release manifest.');
            return validate(JSON.parse(await fs.promises.readFile(filename, 'utf8')));
        } catch (ex) { if (ex.code === 'ENOENT') throw ex; throw new Error(filename + ': ' + ex.message); }
    }
    async function load() {
        const shipped = path.resolve(bundled, 'agent-defaults.json');
        let custom = settings.manifest ? path.resolve(parent.datapath, settings.manifest) : null, files;
        if (custom === shipped) custom = null;
        // check-releases.js passes the shipped manifest as the custom one, from a folder that holds no copy of it.
        try { files = await read(shipped); } catch (ex) { if (!custom || ex.code !== 'ENOENT') throw ex; files = new Map(); }
        // Laid over the shipped pins file by file, so a release that carries only some agents, like a testing
        // build, does not leave the others with nothing to serve.
        if (custom) for (const [name, file] of await read(custom)) files.set(name, file);
        entries.clear();
        for (const [name, file] of files) entries.set(name, file);
        loaded = true;
        updates = CreateAgentReleaseUpdates(settings, client, entries.values(), { root: root, names: names, pinned: new Set(Array.from(entries.values(), file => file.tag)), freeSpace: options.freeSpace, log: message => console.log(message),
            inUse: () => parent.agentBuildDefaults ? parent.agentBuildDefaults.folders() : [] });
        if (activePaths) updates.start();
    }
    async function verified(filename, file) {
        let handle;
        try {
            const entry = await fs.promises.lstat(filename);
            if (!entry.isFile() || entry.size !== file.size) return false;
            handle = await fs.promises.open(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
            const stat = await handle.stat();
            if (!stat.isFile() || stat.size !== file.size) return false;
            const hash = crypto.createHash('sha384');
            for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
            const after = await handle.stat();
            return hash.digest('hex') === file.sha384 && stat.size === after.size && stat.mtimeMs === after.mtimeMs && stat.ctimeMs === after.ctimeMs;
        } catch (ex) { if (ex.code === 'ENOENT' || ex.code === 'ELOOP') return false; throw ex; }
        finally { if (handle) await handle.close(); }
    }
    async function directory(filename) {
        await fs.promises.mkdir(filename, { recursive: true, mode: 0o700 });
        if (!(await fs.promises.lstat(filename)).isDirectory()) throw new Error('Invalid default agent cache directory.');
    }
    async function resolve(file, signal, localFiles) {
        const cache = path.join(root, file.tag), target = path.join(cache, file.filename);
        if (await verified(target, file)) {
            // A file supplied by hand is listed on first use, so SHA256SUMS covers the whole folder.
            if (!(await releaseFolder.sums(cache)).has(file.filename)) await releaseFolder.record(cache, file.filename, (await releaseFolder.hashes(target)).sha256);
            file.status = 'Ready'; return target;
        }
        let local;
        if (await verified(path.join(bundled, file.filename), file)) local = path.join(bundled, file.filename);
        const imported = localFiles && localFiles.find(x => x.sha384 === file.sha384 && x.size === file.size);
        if (!local && imported && await verified(imported.path, file)) local = imported.path;
        if (!local && settings.enabled === false) return null;
        // Checked only now so files already on disk still load after the pass has given up on GitHub.
        if (!local) signal.throwIfAborted();
        // A published asset that failed verification would fail again, so it is fetched once per start.
        if (!local && rejected.has(file.filename)) throw new Error(mismatch);
        await directory(root); await directory(cache);
        await releaseFolder.ensureSpace(cache, file.size, releaseFolder.reserve(settings), options.freeSpace);
        const temp = path.join(cache, '.' + crypto.randomBytes(16).toString('hex') + '.tmp');
        try {
            if (local) {
                await fs.promises.copyFile(local, temp, fs.constants.COPYFILE_EXCL);
            } else {
                announce();
                file.status = 'Downloading'; file.received = 0;
                try {
                    await client.download(file.url, temp, { limit: file.size, signal, progress: received => { file.received = received; } });
                } catch (ex) {
                    if (ex.statusCode === 404) throw new Error('Release asset not found. Publish the configured release and asset before downloading it.');
                    if (ex.statusCode === 401 || ex.statusCode === 403) throw new Error('GitHub denied the public release download. Check that the release is public or retry later.');
                    throw ex;
                }
            }
            if (!await verified(temp, file)) { if (!local) rejected.add(file.filename); throw new Error(mismatch); }
            await fs.promises.chmod(temp, 0o600);
            await fs.promises.rename(temp, target);
            await releaseFolder.record(cache, file.filename, (await releaseFolder.hashes(target)).sha256);
            file.status = 'Ready';
            return target;
        } finally { await fs.promises.unlink(temp).catch(() => {}); }
    }
    function status() {
        return {
            busy: !!busy, activating: !!activating, enabled: settings.enabled !== false, errors: errors.slice(),
            updates: updates ? updates.status() : null,
            files: Array.from(entries.values(), ({ url, ...file }) => ({ ...file }))
        };
    }
    // One line when the first download starts, so a slow link explains a quiet startup. Background retries
    // stay quiet until their files load.
    function announce() {
        if (announced) return;
        announced = true;
        const waiting = Array.from(entries.values()).filter(file => file.status !== 'Ready');
        log('Downloading ' + waiting.length + ' default agent files (' + Math.ceil(waiting.reduce((total, file) => total + file.size, 0) / 1048576) + ' MiB) from GitHub releases...');
    }
    // One warning for all the files that could not be fetched, with the release pages to get them from and
    // the folders they go in.
    function missingWarning(files, cause) {
        const folders = new Map();
        for (const file of files) {
            if (!folders.has(file.tag)) folders.set(file.tag, new Set());
            folders.get(file.tag).add(file.sourceUrl);
        }
        const one = files.length === 1, what = (!one && files.length === entries.size) ? 'the ' + files.length + ' default agent files' : files.map(file => file.filename).join(', ');
        const where = (one ? 'it' : 'them') + ' from ' + Array.from(folders, ([tag, pages]) => Array.from(pages).join(' and ') + ' into "' + path.join(root, tag) + '"').join(', and from ') + '.';
        if (!cause) return 'Agent downloads are disabled and ' + what + (one ? ' is' : ' are') + ' missing. Download ' + where;
        return 'Unable to download ' + what + ' from GitHub: ' + cause.message + ' Retrying in the background. On a server without internet access, download ' + where;
    }
    // Missing files are looked for again in the background, so a network that was down at startup or files
    // copied in by hand need no restart. The wait doubles from a minute up to an hour.
    function retry() {
        clearTimeout(retryTimer); retryTimer = null;
        if (!activePaths || Array.from(entries.keys()).every(name => ready.has(name) || rejected.has(name))) { retries = 0; return; }
        retryTimer = setTimeout(() => { retryTimer = null; prepare(); }, Math.min(3600000, 60000 * Math.pow(2, retries++)));
        retryTimer.unref();
    }
    // Releases before 1.3.0 signed and served whatever sat in the package's agents folder, and a custom
    // file left there now counts for nothing unless it matches the pins. The release CLI runs without a
    // server, and a mismatch in the folder it is pointed at already fails that run.
    async function strays() {
        if (typeof parent.activateAgentDefaults !== 'function') return;
        for (const [name, file] of entries) {
            const local = path.join(bundled, name);
            try { if (!regular(local) || await verified(local, file)) continue; } catch (ex) { continue; }
            errors.push('Ignoring "' + local + '": it does not match the pinned release file. Custom agents belong in "' + path.join(parent.datapath, 'agents') + '".');
        }
        for (const type of Object.values(parent.meshAgentsArchitectureNumbers)) {
            const local = path.join(bundled, type.localname);
            if ((type.base == null) || !regular(local)) continue;
            errors.push('Ignoring "' + local + '": ' + type.localname + ' is built from ' + type.base + ' and meshcmd.js. Custom agents belong in "' + path.join(parent.datapath, 'agents') + '".');
        }
    }
    function prepare(localFiles) {
        if (busy) return busy;
        busy = (async function () {
            errors = [];
            try { if (!loaded) await load(); }
            catch (ex) { errors.push('Unable to read default agent releases: ' + ex.message); return; }
            await strays();
            const controller = new AbortController(), timer = setTimeout(() => controller.abort(new Error('Downloads did not finish within 10 minutes.')), 600000);
            const missing = new Set();
            let cause = null;
            try {
                const pending = Array.from(entries.values()).filter(file => !ready.has(file.filename));
                await Promise.all(Array.from({ length: Math.min(3, pending.length) }, async function () {
                    while (pending.length) {
                        const file = pending.shift();
                        delete file.error; delete file.received;
                        try {
                            const target = await resolve(file, controller.signal, localFiles);
                            if (target) { ready.set(file.filename, target); continue; }
                            file.status = 'Unavailable'; file.error = 'Automatic downloads are disabled. Supply this release file locally.';
                            missing.add(file);
                        } catch (ex) {
                            // Without GitHub every other download would wait out the same timeout, so the rest are stopped
                            // and report why rather than their cancellation.
                            if (ex.unreachable && !controller.signal.aborted) controller.abort(ex);
                            const stopped = controller.signal.aborted && (ex === controller.signal.reason || ex.name === 'AbortError');
                            const reason = ex.unreachable ? ex : stopped ? controller.signal.reason : null;
                            file.status = 'Unavailable'; file.error = (reason || ex).message;
                            if (reason) { cause = cause || reason; missing.add(file); } else errors.push(file.filename + ': ' + ex.message);
                        }
                    }
                }));
            } finally { clearTimeout(timer); }
            // Listed in manifest order, not the order the downloads happened to fail in.
            if (missing.size) errors.unshift(missingWarning(Array.from(entries.values()).filter(file => missing.has(file)), cause));
            // Files that landed after start() froze the paths are switched in by the server, not by a restart.
            if (activePaths && changed()) notify();
            retry();
        })().finally(() => { busy = null; });
        return busy;
    }
    function info(name) {
        const file = entries.get(name);
        if (!file || !ready.has(name) || (activePaths && activePaths.get(name) !== ready.get(name))) return null;
        return { repository: file.repository, tag: file.tag, sourceUrl: file.sourceUrl, sha384: file.sha384 };
    }
    // A release folder's repository and channel. Pinned tags are known from the manifest, others from the last check.
    function release(tag) {
        const known = updates ? updates.release(tag) : null, pinned = Array.from(entries.values()).find(file => file.tag === tag);
        if (!pinned) return known;
        return Object.assign({}, known, { pinned: true, repository: pinned.repository, sourceUrl: pinned.sourceUrl });
    }
    function start() {
        // Signing and table loading must see the same files after the startup download wait ends.
        if (!activePaths) activePaths = new Map(Array.from(names, name => [name, current(name)]));
        if (updates) updates.start();
        if (!busy) retry();
    }
    return { prepare, status, sourcePath, info, release, start, activate, checkUpdates: () => updates ? updates.check(true) : Promise.resolve() };
}

// Agent file inspection for the catalog and uploads: ELF, PE, Mach-O and Android APK
const binary = (function () {
    const policyGuids = ['b996015880544a19b7f7e9be44914c18', 'b996015880544a19b7f7e9be44914c19'];

    function inspect(data, architectures) {
        if (!Buffer.isBuffer(data) || data.length < 64 || data.length > 64 * 1024 * 1024) throw new Error('Agent files must be between 64 bytes and 64 MiB.');
        function range(offset, size) {
            if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(size) || offset < 0 || size < 0 || offset + size > data.length) throw new Error('Invalid executable offsets.');
            return offset;
        }
        let little = true;
        const u16 = p => little ? data.readUInt16LE(range(p, 2)) : data.readUInt16BE(range(p, 2));
        const u32 = p => little ? data.readUInt32LE(range(p, 4)) : data.readUInt32BE(range(p, 4));
        function u64(p) {
            const value = little ? data.readBigUInt64LE(range(p, 8)) : data.readBigUInt64BE(range(p, 8));
            if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('Executable offset is too large.');
            return Number(value);
        }
        function string(offset, end) {
            range(offset, end - offset);
            const zero = data.indexOf(0, offset);
            if (zero < offset || zero >= end || zero - offset > 4096) throw new Error('Invalid executable string.');
            return data.toString('utf8', offset, zero);
        }
        let platform, cpu, ids = [];
        const metadata = {};
        if (data.subarray(0, 4).toString('hex') === '7f454c46') {
            if (![1, 2].includes(data[4]) || ![1, 2].includes(data[5]) || data[6] !== 1) throw new Error('Unsupported ELF header.');
            little = data[5] === 1;
            const wide = data[4] === 2, word = wide ? u64 : u32, machine = u16(18);
            if (![2, 3].includes(u16(16)) || !word(24)) throw new Error('Use an executable agent, not a library or object file.');
            cpu = ({ 3: 'x86', 62: 'x86_64', 40: 'arm', 183: 'arm64', 8: little ? 'mipsel' : 'mips', 243: 'riscv64' })[machine];
            const phoff = word(wide ? 32 : 28), phsize = u16(wide ? 54 : 42), phnum = u16(wide ? 56 : 44);
            if (!phnum || phnum > 1024 || phsize < (wide ? 56 : 32)) throw new Error('Invalid ELF program headers.');
            range(phoff, phsize * phnum);
            let openbsd = false;
            for (let i = 0; i < phnum; i++) {
                const p = phoff + i * phsize, type = u32(p), offset = word(p + (wide ? 8 : 4)), size = word(p + (wide ? 32 : 16));
                range(offset, size);
                if (type === 3) metadata.interpreter = string(offset, offset + size);
                if (type === 4) {
                    for (let n = offset; n + 12 <= offset + size;) {
                        const names = u32(n), desc = u32(n + 4), kind = u32(n + 8), next = n + 12 + Math.ceil(names / 4) * 4 + Math.ceil(desc / 4) * 4;
                        if (next > offset + size || next <= n) throw new Error('Invalid ELF note.');
                        if (names === 8 && data.toString('ascii', n + 12, n + 19) === 'FreeBSD' && kind === 1 && desc === 4) metadata.freebsdAbi = u32(n + 20);
                        if (names === 8 && data.toString('ascii', n + 12, n + 19) === 'OpenBSD' && kind === 1) openbsd = true;
                        n = next;
                    }
                }
            }
            // OpenBSD executables keep the System V ABI byte, so only their ident note tells them apart from Linux.
            platform = data[7] === 9 || metadata.freebsdAbi || metadata.interpreter === '/libexec/ld-elf.so.1' ? 'freebsd' : (data[7] === 12 || openbsd || metadata.interpreter === '/usr/libexec/ld.so' ? 'openbsd' : ([0, 3].includes(data[7]) ? 'linux' : null));
            const shoff = word(wide ? 40 : 32), shsize = u16(wide ? 58 : 46), shnum = u16(wide ? 60 : 48);
            if (shnum > 4096 || (shnum && shsize < (wide ? 64 : 40))) throw new Error('Invalid ELF section headers.');
            range(shoff, shsize * shnum);
            const sections = [];
            for (let i = 0; i < shnum; i++) {
                const p = shoff + i * shsize;
                sections.push({ type: u32(p + 4), offset: word(p + (wide ? 24 : 16)), size: word(p + (wide ? 32 : 20)), link: u32(p + (wide ? 40 : 24)) });
            }
            // The newest GLIBC_ version the file asks for is the oldest glibc it starts on.
            const versions = []; let versionCount = 0;
            for (const section of sections.filter(x => x.type === 0x6ffffffe)) {
                const strings = sections[section.link];
                if (!strings) throw new Error('Invalid ELF version table.');
                range(strings.offset, strings.size); range(section.offset, section.size);
                let p = section.offset;
                for (let count = 0; p < section.offset + section.size && count < 4096; count++) {
                    if (p + 16 > section.offset + section.size) throw new Error('Invalid ELF version entry.');
                    let a = p + u32(p + 8); const total = u16(p + 2), next = u32(p + 12);
                    if (total > 4096) throw new Error('Too many ELF versions.');
                    for (let j = 0; j < total; j++) {
                        if (a < section.offset || a + 16 > section.offset + section.size) throw new Error('Invalid ELF version requirement.');
                        if (++versionCount > 65536) throw new Error('Too many ELF version requirements.');
                        const name = string(strings.offset + u32(a + 8), strings.offset + strings.size);
                        if (/^GLIBC_[0-9]+(?:\.[0-9]+){1,2}$/.test(name)) versions.push(name.slice(6));
                        const advance = u32(a + 12);
                        if (j + 1 < total && advance < 16) throw new Error('Invalid ELF version chain.');
                        a += advance;
                    }
                    if (!next) break;
                    if (next < 16) throw new Error('Invalid ELF version chain.');
                    p += next;
                }
            }
            versions.sort((a, b) => { const x = a.split('.').map(Number), y = b.split('.').map(Number); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) - (y[i] || 0); } return 0; });
            if (versions.length) metadata.glibcRequired = versions.at(-1);
            if ((metadata.interpreter || '').includes('ld-musl-')) metadata.libc = 'musl';
            if (platform === 'freebsd') ids = cpu === 'x86_64' ? [30] : [];
            else if (platform === 'openbsd') ids = cpu === 'x86_64' ? [37] : [];
            else if (platform === 'linux') ids = ({ x86: [5, 8, 15, 19], x86_64: [6, 18, 20, 33, 36], arm: [9, 10, 13, 24, 25, 27, 35], arm64: [26, 32, 41], mips: [7, 28], mipsel: [40], riscv64: [45] })[cpu] || [];
            if (wide !== ['x86_64', 'arm64', 'riscv64'].includes(cpu)) throw new Error('ELF word size does not match its CPU.');
        } else if (data.toString('ascii', 0, 2) === 'MZ') {
            const pe = u32(60); range(pe, 24);
            if (u32(pe) !== 0x4550) throw new Error('Invalid PE signature.');
            const machine = u16(pe + 4), sections = u16(pe + 6), optional = pe + 24, size = u16(pe + 20), magic = u16(optional), wide = magic === 0x20b;
            if (![0x10b, 0x20b].includes(magic) || size < (wide ? 152 : 136) || !sections || sections > 96 || (u16(pe + 22) & 0x2000)) throw new Error('Use a supported Windows executable agent.');
            range(optional, size); range(optional + size, sections * 40);
            for (let i = 0; i < sections; i++) { const p = optional + size + i * 40; range(u32(p + 20), u32(p + 16)); }
            platform = 'windows'; cpu = ({ 0x14c: 'x86', 0x8664: 'x86_64', 0xaa64: 'arm64' })[machine];
            if (wide !== ['x86_64', 'arm64'].includes(cpu)) throw new Error('PE word size does not match its CPU.');
            ids = ({ x86: [1, 3, 21, 22], x86_64: [2, 4], arm64: [42, 43] })[cpu] || [];
            const table = optional + (wide ? 144 : 128), certificate = u32(table), certificateSize = u32(table + 4);
            if (certificate) { range(certificate, certificateSize); if (certificate < table + 8 || !certificateSize) throw new Error('Invalid PE signature table.'); }
            metadata.signed = certificate !== 0;
        } else if ([0xfeedface, 0xfeedfacf].includes(data.readUInt32LE(0))) {
            const wide = u32(0) === 0xfeedfacf, machine = u32(4), commands = u32(16), size = u32(20);
            if (u32(12) !== 2 || commands > 4096) throw new Error('Upload a Mach-O executable agent.');
            platform = 'macos'; cpu = ({ 7: 'x86', 0x1000007: 'x86_64', 0x100000c: 'arm64' })[machine];
            if (wide !== ['x86_64', 'arm64'].includes(cpu)) throw new Error('Mach-O word size does not match its CPU.');
            ids = ({ x86: [11], x86_64: [16], arm64: [29] })[cpu] || [];
            const start = wide ? 32 : 28; range(start, size); let p = start;
            for (let i = 0; i < commands; i++) {
                const cmd = u32(p), length = u32(p + 4);
                if (length < 8 || p + length > start + size) throw new Error('Invalid Mach-O load command.');
                let version;
                if (cmd === 0x24 && length >= 16) version = u32(p + 8);
                if (cmd === 0x32 && length >= 24 && u32(p + 8) === 1) version = u32(p + 12);
                if (version) metadata.minimumMacos = (version >>> 16) + '.' + ((version >>> 8) & 255) + ((version & 255) ? ('.' + (version & 255)) : '');
                if (cmd === 0x1d && length >= 16) { range(u32(p + 8), u32(p + 12)); metadata.signed = true; }
                p += length;
            }
            if (p !== start + size) throw new Error('Invalid Mach-O command count.');
        } else if (data.readUInt32LE(0) === 0x04034b50) {
            // An APK is a ZIP file, so it is recognised from its central directory rather than unpacked.
            const eocd = data.lastIndexOf('PK\x05\x06', data.length - 22);
            if (eocd < 0 || eocd < data.length - 65557 || eocd + 22 + u16(eocd + 20) !== data.length) throw new Error('Invalid APK archive.');
            const count = u16(eocd + 10), size = u32(eocd + 12), offset = u32(eocd + 16), names = new Set();
            if (offset + size > eocd) throw new Error('Invalid APK archive.');
            for (let i = 0, p = offset; i < count; i++) {
                if (p + 46 > offset + size || u32(p) !== 0x02014b50 || p + 46 + u16(p + 28) > offset + size) throw new Error('Invalid APK central directory.');
                names.add(data.toString('utf8', p + 46, p + 46 + u16(p + 28)));
                p += 46 + u16(p + 28) + u16(p + 30) + u16(p + 32);
            }
            if (!names.has('AndroidManifest.xml') || !names.has('classes.dex')) throw new Error('Use a native ELF, PE or Mach-O agent file, or an Android APK. Other archives and universal agent files are not supported.');
            if (data.toString('latin1', Math.max(0, offset - 16), offset) !== 'APK Sig Block 42' && !Array.from(names).some(x => /^META-INF\/[^/]+\.(RSA|DSA|EC)$/i.test(x))) throw new Error('Use a signed Android APK.');
            const abis = Array.from(new Set(Array.from(names).filter(x => /^lib\/[^/]+\/[^/]+\.so$/.test(x)).map(x => x.split('/')[1]))).sort();
            platform = 'android'; cpu = abis.length ? abis.join(', ') : 'any'; ids = [14];
            metadata.signed = true;
        } else { throw new Error('Use a native ELF, PE or Mach-O agent file, or an Android APK. Other archives and universal agent files are not supported.'); }
        if (!platform || !cpu || !ids.length) throw new Error('This executable architecture is not supported.');
        if (policyGuids.includes(data.subarray(-16).toString('hex'))) throw new Error('This file contains embedded connection settings. Use an unconfigured agent file.');
        const candidates = ids.filter(id => architectures[id]).map(id => ({ id, name: architectures[id].desc }));
        if (!candidates.length) throw new Error('No supported MeshAgent type matches this executable.');
        return { platform, cpu, metadata, candidates };
    }
    // Shown with each file, so a build that needs a newer system is noticed before it becomes the default.
    function requirements(metadata) {
        const result = [];
        if (metadata.glibcRequired) result.push('glibc ' + metadata.glibcRequired + '+');
        if (metadata.libc === 'musl') result.push('musl');
        if (metadata.minimumMacos) result.push('macOS ' + metadata.minimumMacos + '+');
        if (Number.isInteger(metadata.freebsdAbi)) result.push('FreeBSD ' + Math.floor(metadata.freebsdAbi / 100000) + '+');
        return result.join(', ');
    }
    return { inspect, requirements };
})();

// ZIP extraction for imports: GitHub Actions artifacts and zipped agent files
const archive = (function () {
    function native(header) {
        return ['7f454c46', 'cffaedfe', 'cefaedfe'].includes(header.subarray(0, 4).toString('hex')) || header.subarray(0, 2).toString() === 'MZ';
    }
    async function unpack(filename, directory, budget, signal) {
        const handle = await fs.promises.open(filename, 'r');
        let zip;
        try {
            const header = Buffer.alloc(4);
            await handle.read(header, 0, 4, 0);
            if (header.readUInt32LE(0) !== 0x04034b50) return null;
            const reader = new Reader();
            reader.size = (await handle.stat()).size;
            reader.readUint8Array = async function (offset, length) {
                if (signal.aborted) throw new Error('Import cancelled or timed out.');
                if (!Number.isSafeInteger(offset) || !Number.isSafeInteger(length) || offset < 0 || length < 0 || offset + length > reader.size) throw new Error('Invalid ZIP offsets.');
                const data = Buffer.alloc(length);
                let read = 0;
                while (read < length) {
                    const result = await handle.read(data, read, length - read, offset + read);
                    if (!result.bytesRead) throw new Error('Truncated ZIP archive.');
                    read += result.bytesRead;
                }
                return data;
            };
            zip = new ZipReader(reader, { useWebWorkers: false });
            // An APK is itself the agent file, and it has far more entries than the unpack budget allows.
            const listing = await zip.getEntries();
            if (listing.some(x => x.filename === 'AndroidManifest.xml') && listing.some(x => x.filename === 'classes.dex')) return null;
            const files = [], skipped = [], names = new Set();
            for await (const entry of zip.getEntriesGenerator()) {
                if (signal.aborted) throw new Error('Import cancelled or timed out.');
                const name = entry.filename, type = (entry.externalFileAttributes >>> 16) & 0xf000;
                if (++budget.entries > 512 || name.length > 1024 || name.includes('\\') || name.includes('\0') || /^[a-zA-Z]:/.test(name) || name.startsWith('/') || name.split('/').some(x => x === '..' || x === '.') || names.has(name.toLowerCase())) throw new Error('Unsafe or duplicate ZIP entry.');
                names.add(name.toLowerCase());
                if (type && type !== 0x8000 && type !== 0x4000) throw new Error('ZIP links and special files are not supported.');
                if (name.endsWith('/')) continue;
                if (type === 0x4000 || entry.encrypted || !Number.isSafeInteger(entry.uncompressedSize) || entry.uncompressedSize > 64 * 1024 * 1024 || budget.bytes + entry.uncompressedSize > 128 * 1024 * 1024) throw new Error('ZIP must be unencrypted, at most 64 MiB per file and 128 MiB unpacked.');
                const target = path.join(directory, 'entry-' + budget.entries), head = Buffer.alloc(4), output = await fs.promises.open(target, 'wx', 0o600);
                let length = 0;
                try {
                    await entry.getData(new WritableStream({ async write(chunk) {
                        if (length < 4) Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).copy(head, length, 0, Math.min(4 - length, chunk.length));
                        length += chunk.length; budget.bytes += chunk.length;
                        if (length > entry.uncompressedSize || length > 64 * 1024 * 1024 || budget.bytes > 128 * 1024 * 1024) throw new Error('ZIP exceeds the unpacked size limit.');
                        await output.writeFile(chunk);
                    } }), { signal, checkSignature: true, useWebWorkers: false });
                    if (length !== entry.uncompressedSize) throw new Error('ZIP entry size does not match.');
                } finally { await output.close(); }
                if (native(head)) {
                    if (++budget.files > 16) throw new Error('Select archives containing at most 16 native binaries in total.');
                    files.push({ originalFilename: path.posix.basename(name), path: target, archivePath: name });
                } else { skipped.push(name); await fs.promises.unlink(target); }
            }
            return { files, skipped };
        } catch (ex) {
            if (signal.aborted) throw new Error('Import cancelled or timed out.');
            throw new Error(ex.message && /ZIP|native binaries/.test(ex.message) ? ex.message : 'ZIP extraction or integrity check failed.');
        } finally { if (zip) await zip.close(); await handle.close(); }
    }
    return { unpack };
})();

// The builds server defaults are chosen from: each folder under meshcentral-data/agentbuilds. Release folders
// hold files under their served names and a SHA256SUMS, uploaded and imported builds a manifest.json.
function CreateAgentCatalog(parent) {
    const root = path.join(parent.datapath, 'agentbuilds');
    const files = new Map();
    const safeName = value => (typeof value === 'string') && /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(value);

    // The agent types served from a file. MeshCmd is built from another file and the tools are not agents.
    function types(name) {
        return Object.values(parent.meshAgentsArchitectureNumbers).filter(type => (type.localname === name) && (type.base == null) && ((type.id < 10000) || (type.id === 10005))).map(type => type.id).sort((a, b) => a - b);
    }
    function signature(stat) { return [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(':'); }
    // Hashes and executable details of one file, read again only once the file changes.
    async function inspect(filename) {
        let stat;
        try { stat = await fs.promises.lstat(filename); } catch (ex) { files.delete(filename); return { status: (ex.code === 'ENOENT') ? 'missing' : 'unreadable' }; }
        if (!stat.isFile() || (stat.size > 64 * 1024 * 1024)) return { status: 'unreadable' };
        const key = signature(stat), cached = files.get(filename);
        if (cached && (cached.key === key)) return cached.result;
        const result = fs.promises.readFile(filename).then(async function (data) {
            if (signature(await fs.promises.lstat(filename)) !== key) return { status: 'changed' };
            const file = { status: 'available', size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'), sha384: crypto.createHash('sha384').update(data).digest('hex') };
            try {
                const info = binary.inspect(data, parent.meshAgentsArchitectureNumbers);
                Object.assign(file, { platform: info.platform, cpu: info.cpu, requirements: binary.requirements(info.metadata), signed: info.metadata.signed === true });
            } catch (ex) { file.problem = ex.message; }
            return file;
        }).catch(() => ({ status: 'unreadable' }));
        files.set(filename, { key, result });
        return result;
    }
    function link(value) {
        try {
            const url = httpsDownloads.parseUrl(value);
            return (url.hostname === 'github.com') ? url.href : null;
        } catch (ex) { return null; }
    }
    // Where an import came from, for the Source and verification details. Only public HTTPS links are kept, so a
    // manifest edited by hand cannot put anything else in the page.
    function provenance(source) {
        if (!source || !['url', 'github-actions', 'github-release'].includes(source.kind)) return null;
        const url = value => { try { return httpsDownloads.sourceUrl(value); } catch (ex) { return null; } };
        const result = { kind: source.kind, url: url(source.url), repository: source.repository, tag: source.tag, branch: source.branch, event: source.event, headRepository: source.headRepository, runId: source.runId, runAttempt: source.runAttempt, commit: /^[a-f0-9]{40}$/.test(source.commit) ? source.commit : null, commitUrl: link(source.commitUrl), downloads: [] };
        for (const item of Array.isArray(source.downloads) ? source.downloads.slice(0, 16) : []) {
            if (item && /^[a-f0-9]{64}$/.test(item.sha256)) result.downloads.push({ name: item.name, url: url(item.url), sha256: item.sha256, digestVerified: item.digestVerified === true });
        }
        return result;
    }
    function valid(manifest) {
        if (!manifest || (manifest.schemaVersion !== 1) || (typeof manifest.name !== 'string') || !manifest.name || (manifest.name.length > 128) ||
            !['stable', 'testing', 'nightly', 'pull-request', 'custom'].includes(manifest.channel) || !Array.isArray(manifest.artifacts) ||
            !manifest.artifacts.length || (manifest.artifacts.length > 16)) return false;
        const names = new Set();
        for (const artifact of manifest.artifacts) {
            if (!artifact || !safeName(artifact.filename) || names.has(artifact.filename.toLowerCase()) || !Number.isInteger(artifact.agentId) ||
                !Number.isSafeInteger(artifact.size) || (artifact.size <= 0) || !artifact.hashes ||
                !/^[a-f0-9]{64}$/.test(artifact.hashes.sha256) || !/^[a-f0-9]{96}$/.test(artifact.hashes.sha384)) return false;
            names.add(artifact.filename.toLowerCase());
        }
        return true;
    }
    async function manifestOf(folder) {
        const filename = path.join(folder, 'manifest.json'), stat = await fs.promises.lstat(filename);
        if (!stat.isFile() || (stat.size > 1024 * 1024)) throw new Error('Invalid manifest.json.');
        const manifest = JSON.parse(await fs.promises.readFile(filename, 'utf8'));
        if (!valid(manifest)) throw new Error('Invalid manifest.json.');
        return manifest;
    }
    // A file is usable when it matches its line in SHA256SUMS. A folder without one was supplied by hand, and
    // its files are trusted like the agents folder.
    async function release(id, folder, entries) {
        const names = entries.filter(x => x.isFile() && types(x.name).length).map(x => x.name).sort();
        if (!names.length) return null;
        const listing = entries.some(x => x.isFile() && (x.name === 'SHA256SUMS'));
        const sums = listing ? await releaseFolder.sums(folder) : new Map();
        const info = (parent.agentDefaults && parent.agentDefaults.release(id)) || {};
        const build = { id, kind: 'release', name: id, listing, pinned: info.pinned === true, prerelease: info.prerelease === true, repository: info.repository || null, sourceUrl: info.sourceUrl || null, date: info.publishedAt || null, files: [] };
        for (const name of names) {
            const file = Object.assign({ filename: name, served: name, ids: types(name) }, await inspect(path.join(folder, name)));
            file.state = (file.status !== 'available') ? file.status : (!listing ? 'local' : (!sums.has(name) ? 'unlisted' : ((sums.get(name) === file.sha256) ? 'verified' : 'mismatch')));
            file.usable = (file.state === 'verified') || (file.state === 'local');
            build.files.push(file);
        }
        return build;
    }
    async function custom(id, folder, manifest) {
        const build = { id, kind: 'custom', name: manifest.name, channel: manifest.channel, date: (typeof manifest.uploadedAt === 'string') ? manifest.uploadedAt : null, source: provenance(manifest.source), workflows: [], files: [] };
        for (const workflow of Array.isArray(manifest.workflows) ? manifest.workflows.slice(0, 16) : []) {
            if (workflow && Number.isSafeInteger(workflow.runId) && link(workflow.url)) build.workflows.push({ id: workflow.runId, name: (typeof workflow.path === 'string') ? path.posix.basename(workflow.path).replace(/\.ya?ml$/, '') : String(workflow.runId), url: link(workflow.url) });
        }
        for (const artifact of manifest.artifacts) {
            const type = parent.meshAgentsArchitectureNumbers[artifact.agentId], ids = type ? types(type.localname) : [];
            const file = Object.assign({ filename: artifact.filename, served: ids.length ? type.localname : null, ids }, await inspect(path.join(folder, artifact.filename)));
            const matches = (file.size === artifact.size) && (file.sha256 === artifact.hashes.sha256) && (file.sha384 === artifact.hashes.sha384);
            file.state = (file.status !== 'available') ? file.status : (!ids.length ? 'unknowntype' : (matches ? 'verified' : 'mismatch'));
            file.usable = file.state === 'verified';
            build.files.push(file);
        }
        return build;
    }
    async function read(id) {
        if (!safeName(id)) return null;
        const folder = path.join(root, id);
        let entries;
        try { entries = await fs.promises.readdir(folder, { withFileTypes: true }); } catch (ex) { if ((ex.code === 'ENOENT') || (ex.code === 'ENOTDIR')) return null; throw ex; }
        if (!(await fs.promises.lstat(folder)).isDirectory()) return null;
        if (!entries.some(x => x.isFile() && (x.name === 'manifest.json'))) return release(id, folder, entries);
        return custom(id, folder, await manifestOf(folder));
    }
    async function list() {
        const result = { builds: [], errors: [] };
        let entries = [];
        try { entries = await fs.promises.readdir(root, { withFileTypes: true }); } catch (ex) { if (ex.code !== 'ENOENT') result.errors.push('Unable to read "' + root + '": ' + ex.message); }
        for (const entry of entries) {
            if (!entry.isDirectory() || !safeName(entry.name)) continue;
            try { const build = await read(entry.name); if (build) result.builds.push(build); }
            catch (ex) { result.errors.push(entry.name + ': ' + ex.message); }
        }
        return result;
    }
    async function resolve(id, filename) {
        const build = await read(id), file = build && build.files.find(x => x.filename === filename);
        if (!file || !file.usable) throw new Error('the file is missing or no longer matches its build.');
        return { path: path.join(root, id, filename), build, file };
    }
    async function remove(id) {
        const build = await read(id);
        if (!build || (build.kind !== 'custom')) throw new Error('Only uploaded and imported builds can be removed.');
        // Moved aside first, so a removal that fails half way never leaves a broken build in the list.
        const temp = path.join(root, '.removed-' + crypto.randomBytes(16).toString('hex'));
        await fs.promises.rename(path.join(root, id), temp);
        await fs.promises.rm(temp, { recursive: true, force: true });
    }
    return { root, types, list, read, resolve, remove };
}

// Uploads are staged privately and inspected, and become a build only once an administrator has reviewed them
function CreateAgentBuildUpload(parent, catalog) {
    const root = path.join(catalog.root, '.staging'), busy = new Set(), receiving = new Set();
    let uploads = 0;
    const owner = user => crypto.createHash('sha256').update(user._id).digest('hex');
    function draftPath(user, token) {
        if (!/^[a-f0-9]{32}$/.test(token || '')) throw new Error('Invalid upload review');
        return path.join(root, owner(user), token);
    }
    async function mkdir(directory) {
        await fs.promises.mkdir(directory, { recursive: true, mode: 0o700 });
        if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error('Invalid upload directory');
    }
    async function cleanup(directory) {
        let entries;
        try { entries = await fs.promises.readdir(directory, { withFileTypes: true }); } catch (ex) { if (ex.code === 'ENOENT') return []; throw ex; }
        const remaining = [];
        for (const entry of entries) {
            if (!entry.isDirectory() || !/^[a-f0-9]{32}$/.test(entry.name)) continue;
            const filename = path.join(directory, entry.name), stat = await fs.promises.lstat(filename);
            if (Date.now() - stat.mtimeMs > 1800000 && !busy.has(filename)) {
                await fs.promises.rm(path.join(catalog.root, '.upload-custom-' + entry.name), { recursive: true, force: true });
                await fs.promises.rm(filename, { recursive: true, force: true });
            }
            else remaining.push(entry.name);
        }
        return remaining;
    }
    async function receive(user, req) {
        return stage(user, async function (destination) {
            const files = await new Promise((resolve, reject) => {
                const form = new (require('multiparty').Form)({ uploadDir: destination, maxFilesSize: 128 * 1024 * 1024, maxFields: 16, maxFieldsSize: 16384 });
                form.parse(req, (err, fields, files) => err ? reject(new Error('Upload failed. Use at most 16 files, 64 MiB each and 128 MiB total.')) : resolve(Object.values(files || {}).flat()));
            });
            return { files };
        });
    }
    async function stage(user, produce) {
        const directory = path.join(root, owner(user));
        if (uploads >= 4 || receiving.has(directory)) throw new Error('Another upload is being processed. Try again shortly.');
        uploads++; receiving.add(directory);
        const token = crypto.randomBytes(16).toString('hex'), destination = draftPath(user, token);
        busy.add(destination);
        try {
            await mkdir(directory);
            if ((await cleanup(directory)).length >= 2) throw new Error('Finish or discard an existing upload before adding another build.');
            await fs.promises.mkdir(destination, { mode: 0o700 });
            const result = await produce(destination), files = result.files;
            if (!files.length || files.length > 16) throw new Error('Select between 1 and 16 agent files.');
            const names = new Set(), artifacts = [], rejected = [];
            let total = 0;
            for (const file of files) {
                const filename = file.originalFilename;
                // A SHA256SUMS would make the release pruning treat the build as a release copy and delete it.
                if (typeof filename !== 'string' || !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(filename) || names.has(filename.toLowerCase()) || ['manifest.json', 'sha256sums'].includes(filename.toLowerCase())) throw new Error('Use unique agent filenames containing letters, numbers, dots, underscores or hyphens.');
                names.add(filename.toLowerCase());
                if (path.dirname(file.path) !== destination) throw new Error('Invalid upload path');
                const stat = await fs.promises.lstat(file.path);
                if (!stat.isFile() || stat.size > 64 * 1024 * 1024 || (total += stat.size) > 128 * 1024 * 1024) throw new Error(filename + ': each agent file must be at most 64 MiB, 128 MiB in total.');
                const data = await fs.promises.readFile(file.path);
                let result;
                // One unsupported file must not discard the batch. It is reported by name and kept out of
                // artifacts, because commit() checks that array's length against the review.
                try { result = binary.inspect(data, parent.meshAgentsArchitectureNumbers); }
                catch (ex) { rejected.push({ filename, error: ex.message }); continue; }
                const stored = 'file-' + artifacts.length;
                await fs.promises.rename(file.path, path.join(destination, stored));
                await fs.promises.chmod(path.join(destination, stored), 0o600);
                artifacts.push({ filename, stored, archivePath: file.archivePath, download: file.download, platform: result.platform, cpu: result.cpu, size: data.length, requirements: binary.requirements(result.metadata), signed: result.metadata.signed === true, candidates: result.candidates,
                    hashes: { sha256: crypto.createHash('sha256').update(data).digest('hex'), sha384: crypto.createHash('sha384').update(data).digest('hex') } });
            }
            if (!artifacts.length) throw new Error(rejected.length ? (rejected[0].filename + ': ' + rejected[0].error) : 'Select between 1 and 16 agent files.');
            const draft = { token, created: Date.now(), userid: user._id, artifacts, source: result.source, channel: result.channel, name: result.name, workflows: result.workflows, skipped: result.skipped, rejected };
            await fs.promises.writeFile(path.join(destination, 'draft.json'), JSON.stringify(draft), { flag: 'wx', mode: 0o600 });
            return { token, expires: draft.created + 1800000, source: draft.source, name: draft.name, skipped: draft.skipped, rejected: draft.rejected, artifacts: artifacts.map(({ stored, ...artifact }) => artifact) };
        } catch (ex) {
            await fs.promises.rm(destination, { recursive: true, force: true });
            throw ex;
        } finally { busy.delete(destination); receiving.delete(directory); uploads--; }
    }
    async function command(user, request) {
        const directory = draftPath(user, request.token);
        if (busy.has(directory)) throw new Error('This upload is already being processed.');
        busy.add(directory);
        try {
            const id = 'custom-' + request.token;
            if (request.op === 'commit') {
                // The answer to a commit that already went through can be lost, and the retry must not fail.
                const existing = await catalog.read(id).catch(() => null);
                if (existing) return { added: true, build: id };
            }
            if (!(await fs.promises.lstat(directory)).isDirectory()) throw new Error('Invalid upload review');
            if (request.op === 'discard') { await fs.promises.rm(directory, { recursive: true }); return { discarded: true }; }
            if (request.op !== 'commit' || request.trusted !== true) throw new Error('Confirm that these are trusted MeshAgent binaries.');
            if (typeof request.name !== 'string' || !request.name.trim() || request.name.length > 128) throw new Error('Enter a build name of at most 128 characters.');
            const filename = path.join(directory, 'draft.json'), stat = await fs.promises.lstat(filename);
            if (!stat.isFile() || stat.size > 1024 * 1024) throw new Error('Invalid upload review');
            const draft = JSON.parse(await fs.promises.readFile(filename, 'utf8'));
            if (draft.userid !== user._id || Date.now() - draft.created > 1800000) throw new Error('The upload review expired. Upload the files again.');
            if (!Array.isArray(request.files) || request.files.length !== draft.artifacts.length) throw new Error('Review every agent file.');
            const artifacts = [], selected = [], served = new Set();
            for (let i = 0; i < draft.artifacts.length; i++) {
                const file = draft.artifacts[i], selection = request.files[i];
                if (selection && selection.include === false) continue;
                if (!selection || !file.candidates.some(x => x.id === selection.agentId)) throw new Error(file.filename + ': select the agent type.');
                const localname = parent.meshAgentsArchitectureNumbers[selection.agentId].localname;
                if (served.has(localname)) throw new Error(file.filename + ': another file in this build is already ' + localname + '. Use one file per agent type.');
                served.add(localname);
                const handle = await fs.promises.open(path.join(directory, file.stored), fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
                let data;
                try {
                    const current = await handle.stat();
                    if (!current.isFile() || current.size > 64 * 1024 * 1024) throw new Error(file.filename + ': this file changed. Upload it again.');
                    data = await handle.readFile();
                } finally { await handle.close(); }
                if (crypto.createHash('sha256').update(data).digest('hex') !== file.hashes.sha256) throw new Error(file.filename + ': this file changed. Upload it again.');
                selected.push(file);
                artifacts.push({ filename: file.filename, agentId: selection.agentId, platform: file.platform, cpu: file.cpu, size: file.size, hashes: file.hashes, archivePath: file.archivePath, download: file.download });
            }
            if (!artifacts.length) throw new Error('Select at least one agent file.');
            const pending = path.join(catalog.root, '.upload-' + id);
            await fs.promises.rm(pending, { recursive: true, force: true });
            await mkdir(catalog.root); await fs.promises.mkdir(pending, { mode: 0o700 });
            try {
                for (const file of selected) await fs.promises.copyFile(path.join(directory, file.stored), path.join(pending, file.filename), fs.constants.COPYFILE_EXCL);
                const manifest = { schemaVersion: 1, name: request.name.trim(), channel: draft.channel || 'custom', source: draft.source || { kind: 'upload' }, workflows: draft.workflows, uploadedAt: new Date().toISOString(), uploadedBy: user._id, artifacts };
                await fs.promises.writeFile(path.join(pending, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
                await fs.promises.rename(pending, path.join(catalog.root, id));
            } catch (ex) { await fs.promises.rm(pending, { recursive: true, force: true }); throw ex; }
            await fs.promises.rm(directory, { recursive: true, force: true }).catch(() => {});
            return { added: true, build: id, name: request.name.trim() };
        } finally { busy.delete(directory); }
    }
    async function expire() {
        const entries = await fs.promises.readdir(root, { withFileTypes: true }).catch(() => []);
        for (const entry of entries) if (entry.isDirectory() && /^[a-f0-9]{64}$/.test(entry.name)) await cleanup(path.join(root, entry.name));
    }
    const expiry = setInterval(() => expire().catch(ex => parent.debug('agentupdate', ex.message)), 600000);
    expiry.unref();
    return { receive, command, stage };
}

// GitHub releases, GitHub Actions artifacts and plain URLs, downloaded into the upload review
function CreateAgentBuildImport(parent, uploads, client) {
    const jobs = new Map(), browsing = new Set(), artifactCache = new Map();
    const config = (parent.config.settings || {}).agentbuilds || {};
    let active = 0;
    if (client == null) client = httpsDownloads.createClient(undefined, undefined, (parent.args && (typeof parent.args.npmproxy == 'string') && parent.args.npmproxy) ? parent.args.npmproxy : undefined);
    function repository(value) {
        if (typeof value !== 'string' || value.length > 201 || !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}\/[a-zA-Z0-9_.-]{1,100}$/.test(value) || ['.', '..'].includes(value.split('/')[1])) throw new Error('Enter a GitHub repository as owner/repository.');
        return value;
    }
    function id(value) { if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid GitHub resource ID.'); return value; }
    function token(value) {
        if (value == null || value === '') return undefined;
        if (typeof value !== 'string' || !/^[a-zA-Z0-9_]{1,255}$/.test(value)) throw new Error('Invalid GitHub token.');
        return value;
    }
    function githubSettings() {
        const names = config.artifactnames || ['meshagent*', 'meshservice*'];
        if (!Array.isArray(names) || !names.length || names.length > 16 || names.some(x => typeof x !== 'string' || !x.length || x.length > 128)) throw new Error('Invalid settings.agentBuilds.artifactNames in config.json.');
        return { credential: token(config.githubtoken), names, patterns: names.map(x => new RegExp('^' + x.split('*').map(x => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*') + '$', 'i')) };
    }
    function availableArtifact(artifact, settings) {
        return !artifact.expired && Date.parse(artifact.expires_at) > Date.now() && artifact.size_in_bytes > 0 && artifact.size_in_bytes <= 128 * 1024 * 1024 && settings.patterns.some(x => x.test(artifact.name));
    }
    async function artifacts(repo, run, credential, signal) {
        const cacheKey = repo.toLowerCase() + '\0' + run + '\0' + crypto.createHash('sha256').update(credential || '').digest('hex');
        const cached = artifactCache.get(cacheKey);
        if (cached && cached.expires > Date.now()) return cached.rows;
        const rows = [];
        for (let page = 1; page <= 10; page++) {
            const data = await api(repo, '/actions/runs/' + run + '/artifacts?per_page=100&page=' + page, credential, signal);
            rows.push(...data.artifacts);
            if (data.total_count <= page * 100 || data.artifacts.length < 100) {
                if (artifactCache.size >= 128) artifactCache.delete(artifactCache.keys().next().value);
                artifactCache.set(cacheKey, { rows, expires: Date.now() + 60000 });
                return rows;
            }
        }
        throw new Error('This workflow run has too many artifacts to browse.');
    }
    async function buildRuns(repo, runs, credential, signal, settings) {
        const rows = new Array(runs.length);
        let index = 0;
        await Promise.all(Array.from({ length: Math.min(4, runs.length) }, async () => {
            while (index < runs.length) {
                const current = index++, run = runs[current];
                if (run.status !== 'completed' || run.conclusion !== 'success') continue;
                const files = (await artifacts(repo, id(run.id), credential, signal)).filter(x => availableArtifact(x, settings));
                if (files.length) { rows[current] = runRow(repo, run); rows[current].detail += ' / ' + files.length + ' agent artifacts'; }
            }
        }));
        return rows.filter(Boolean);
    }
    function sha(value) { if (typeof value !== 'string' || !/^[a-f0-9]{40}$/.test(value)) throw new Error('GitHub did not return a source commit.'); return value; }
    function digest(value) {
        if (value == null || value === '') return undefined;
        if (typeof value !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(value)) throw new Error('Unsupported GitHub digest.');
        return value.slice(7);
    }
    function api(repo, suffix, credential, signal) { return client.getJson('https://api.github.com/repos/' + repo + suffix, credential, signal); }
    function runSource(repo, run) {
        const commit = sha(run.head_sha);
        return { kind: 'github-actions', repository: repo, commit, commitUrl: 'https://github.com/' + repo + '/commit/' + commit, branch: run.head_branch, event: run.event, headRepository: run.head_repository && run.head_repository.full_name, runId: id(run.id), runAttempt: run.run_attempt, workflow: run.path, conclusion: run.conclusion, url: 'https://github.com/' + repo + '/actions/runs/' + run.id };
    }
    function runRow(repo, run) {
        return { id: id(run.id), name: run.name, detail: [run.created_at, run.event, run.head_branch, sha(run.head_sha).slice(0, 12), run.conclusion || run.status].filter(Boolean).join(' / '), available: run.status === 'completed' && run.conclusion === 'success', source: runSource(repo, run) };
    }
    async function browse(request, credential, signal, settings) {
        const repo = repository(request.repository), page = request.page == null ? 1 : id(request.page);
        if (page > 50) throw new Error('Narrow the search to a branch, commit or run.');
        const paging = 'per_page=20&page=' + page;
        if (request.kind === 'releases') {
            const rows = await api(repo, '/releases?' + paging, credential, signal);
            return { items: rows.filter(x => !x.draft).map(x => ({ id: x.id, name: x.name || x.tag_name, detail: [x.tag_name, x.prerelease ? 'Prerelease' : 'Release', x.published_at].join(' / '), available: true })), more: rows.length === 20, page };
        }
        if (request.kind === 'assets') {
            const release = await api(repo, '/releases/' + id(request.release), credential, signal);
            if (release.draft) throw new Error('Draft releases cannot be imported.');
            const rows = await api(repo, '/releases/' + release.id + '/assets?' + paging, credential, signal);
            // The zip of the whole release holds the same files as the assets beside it.
            return { items: rows.filter(x => x.name !== 'agents-' + release.tag_name + '.zip').map(x => ({ id: x.id, name: x.name, size: x.size, available: x.state === 'uploaded' && x.size <= 128 * 1024 * 1024, digest: x.digest })), more: rows.length === 20, page };
        }
        if (request.kind === 'artifacts') {
            const run = await api(repo, '/actions/runs/' + id(request.run), credential, signal);
            const rows = (await artifacts(repo, run.id, credential, signal)).filter(x => availableArtifact(x, settings));
            return { source: runSource(repo, run), items: rows.slice((page - 1) * 20, page * 20).map(x => ({ id: x.id, name: x.name, size: x.size_in_bytes, detail: 'Expires ' + x.expires_at, available: run.status === 'completed' && run.conclusion === 'success', digest: x.digest })), more: rows.length > page * 20, page };
        }
        if (request.kind === 'run') return { items: await buildRuns(repo, [await api(repo, '/actions/runs/' + id(Number(request.filter)), credential, signal)], credential, signal, settings), more: false, page: 1 };
        if (!['runs', 'pull-request'].includes(request.kind)) throw new Error('Invalid GitHub source.');
        let filter = '', pull;
        if (request.kind === 'pull-request') {
            pull = await api(repo, '/pulls/' + id(Number(request.filter)), credential, signal);
            filter = '&head_sha=' + sha(pull.head.sha);
        } else if (request.filter) {
            if (typeof request.filter !== 'string' || request.filter.length > 200) throw new Error('Invalid branch or commit filter.');
            filter = (/^[a-f0-9]{40}$/.test(request.filter) ? '&head_sha=' : '&branch=') + encodeURIComponent(request.filter);
        }
        const data = await api(repo, '/actions/runs?' + paging + '&status=success' + filter, credential, signal);
        return { items: await buildRuns(repo, data.workflow_runs, credential, signal, settings), more: Math.min(data.total_count, 1000) > page * 20, page, note: pull ? 'PR #' + pull.number + ': ' + pull.title + '. Runs for head commit ' + pull.head.sha + '.' : undefined };
    }
    async function resolve(request, credential, signal) {
        if (request.kind === 'url') {
            const url = httpsDownloads.parseUrl(request.url);
            let filename = request.filename;
            if (!filename) { try { filename = decodeURIComponent(url.pathname.split('/').pop()); } catch (ex) {} }
            if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/.test(filename || '')) throw new Error('Enter a filename containing letters, numbers, dots, underscores or hyphens.');
            if (request.sha256 && (typeof request.sha256 !== 'string' || !/^[a-fA-F0-9]{64}$/.test(request.sha256))) throw new Error('Expected SHA256 must contain 64 hexadecimal characters.');
            return { name: filename, channel: 'custom', source: { kind: 'url', url: httpsDownloads.sourceUrl(url.href) }, downloads: [{ url: url.href, filename, sha256: request.sha256 && request.sha256.toLowerCase() }] };
        }
        const repo = repository(request.repository);
        if (!Array.isArray(request.ids) || request.ids.length < 1 || request.ids.length > 16 || new Set(request.ids).size !== request.ids.length) throw new Error('Select between 1 and 16 GitHub downloads.');
        request.ids.forEach(id);
        const downloads = [];
        if (request.kind === 'artifacts') {
            if (!credential) throw new Error('Configure settings.agentBuilds.githubToken with GitHub Actions read permission, then restart MeshCentral.');
            const run = await api(repo, '/actions/runs/' + id(request.run), credential, signal), source = runSource(repo, run);
            if (run.status !== 'completed' || run.conclusion !== 'success') throw new Error('Select a completed, successful workflow run.');
            for (const artifactId of request.ids) {
                const artifact = await api(repo, '/actions/artifacts/' + artifactId, credential, signal);
                if (!artifact.workflow_run || artifact.workflow_run.id !== run.id || artifact.workflow_run.head_sha !== run.head_sha) throw new Error('Artifact does not belong to the selected run and commit.');
                if (artifact.expired || Date.parse(artifact.expires_at) <= Date.now()) throw new Error('This GitHub artifact has expired. Select a newer build.');
                if (artifact.size_in_bytes > 128 * 1024 * 1024) throw new Error('Artifact exceeds the download limit.');
                if (!availableArtifact(artifact, githubSettings())) throw new Error('Artifact does not match the configured agent artifact names or is empty.');
                downloads.push({ id: artifact.id, name: artifact.name, url: 'https://api.github.com/repos/' + repo + '/actions/artifacts/' + artifactId + '/zip', filename: 'artifact-' + artifactId + '.zip', sha256: digest(artifact.digest) });
            }
            return { name: (repo + ' / ' + run.name + ' / ' + run.head_sha.slice(0, 12)).slice(0, 128), channel: /^pull_request/.test(run.event) ? 'pull-request' : run.event === 'schedule' ? 'nightly' : 'testing', source, workflows: [{ runId: run.id, url: source.url, path: run.path }], downloads };
        }
        if (request.kind !== 'assets') throw new Error('Invalid import source.');
        const release = await api(repo, '/releases/' + id(request.release), credential, signal);
        if (release.draft) throw new Error('Draft releases cannot be imported.');
        // Resolve the tag, not target_commitish, which can still name a moving branch.
        const ref = await api(repo, '/git/ref/tags/' + encodeURIComponent(release.tag_name), credential, signal);
        let commit = ref.object;
        for (let depth = 0; commit && commit.type === 'tag' && depth < 8; depth++) commit = (await api(repo, '/git/tags/' + sha(commit.sha), credential, signal)).object;
        if (!commit || commit.type !== 'commit') throw new Error('Release tag does not resolve to a commit.');
        sha(commit.sha);
        for (const assetId of request.ids) {
            const asset = await api(repo, '/releases/assets/' + assetId, credential, signal);
            const url = httpsDownloads.parseUrl(asset.browser_download_url);
            const parts = url.pathname.split('/');
            if (url.origin !== 'https://github.com' || parts.length !== 7 || (parts[1] + '/' + parts[2]).toLowerCase() !== repo.toLowerCase() || parts[3] !== 'releases' || parts[4] !== 'download' || decodeURIComponent(parts[5]) !== release.tag_name || asset.state !== 'uploaded') throw new Error('Asset does not belong to the selected release.');
            if (asset.size > 128 * 1024 * 1024) throw new Error('Asset exceeds the download limit.');
            downloads.push({ id: asset.id, name: asset.name, url: credential ? 'https://api.github.com/repos/' + repo + '/releases/assets/' + assetId : url.href, filename: asset.name, sha256: digest(asset.digest) });
        }
        const source = { kind: 'github-release', repository: repo, releaseId: release.id, tag: release.tag_name, commit: sha(commit.sha), commitUrl: 'https://github.com/' + repo + '/commit/' + commit.sha, url: 'https://github.com/' + repo + '/releases/tag/' + encodeURIComponent(release.tag_name) };
        return { name: (repo + ' / ' + release.tag_name).slice(0, 128), channel: release.prerelease ? 'testing' : 'stable', source, downloads };
    }
    function report(job) { return { id: job.id, stage: job.stage, received: job.received, total: job.total, file: job.file, index: job.index, count: job.count, error: job.error, draft: job.draft }; }
    async function run(job, user, request, credential) {
        const signal = job.controller.signal;
        const timeout = setTimeout(() => job.controller.abort(), 300000);
        try {
            job.draft = await uploads.stage(user, async directory => {
                const info = await resolve(request, credential, signal), files = [], skipped = [], budget = { entries: 0, bytes: 0, files: 0 };
                let downloaded = 0;
                info.source.downloads = [];
                job.count = info.downloads.length;
                for (const entry of info.downloads) {
                    if (signal.aborted) throw new Error('Import cancelled or timed out.');
                    job.stage = 'downloading'; job.file = entry.name || entry.filename; job.index = info.source.downloads.length + 1; job.received = 0; job.total = null;
                    const target = path.join(directory, 'download-' + job.index);
                    const result = await client.download(entry.url, target, { token: credential, signal, limit: 128 * 1024 * 1024 - downloaded, sha256: entry.sha256, progress: (received, total) => { job.received = received; job.total = total; } });
                    downloaded += result.size;
                    info.source.downloads.push(Object.assign({ id: entry.id, name: entry.name || entry.filename }, result));
                    job.stage = 'inspecting';
                    const unpacked = await archive.unpack(target, directory, budget, signal);
                    if (unpacked) {
                        for (const file of unpacked.files) files.push(Object.assign(file, { download: job.index - 1 }));
                        skipped.push(...unpacked.skipped);
                        await fs.promises.unlink(target);
                    } else {
                        if (result.size > 64 * 1024 * 1024 || (budget.bytes += result.size) > 128 * 1024 * 1024 || ++budget.files > 16) throw new Error('Use at most 16 native binaries, 64 MiB each and 128 MiB total.');
                        files.push({ originalFilename: entry.filename, path: target, download: job.index - 1 });
                    }
                }
                if (signal.aborted) throw new Error('Import cancelled or timed out.');
                if (!files.length) throw new Error('No supported native binaries were found. Select an agent artifact instead of logs or source code.');
                return { ...info, files, skipped };
            });
            if (signal.aborted) { await uploads.command(user, { op: 'discard', token: job.draft.token }); delete job.draft; throw new Error('Import cancelled or timed out.'); }
            job.stage = 'review';
        } catch (ex) { job.stage = signal.aborted ? 'cancelled' : 'failed'; job.error = signal.aborted ? 'Import cancelled or timed out.' : ex.message; }
        finally { clearTimeout(timeout); delete job.controller; active--; job.finished = Date.now(); }
    }
    async function command(user, request) {
        const owner = user._id;
        if (request.op === 'settings') {
            const settings = githubSettings();
            return { tokenConfigured: !!settings.credential, artifactNames: settings.names };
        }
        if (request.op === 'browse') {
            if (browsing.has(owner) || browsing.size >= 4) throw new Error('Another GitHub lookup is in progress.');
            browsing.add(owner);
            const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 20000);
            try { const settings = githubSettings(); return await browse(request, token(request.token) || settings.credential, controller.signal, settings); }
            finally { controller.abort(); clearTimeout(timeout); browsing.delete(owner); }
        }
        if (request.op === 'start') {
            if (active >= 2 || (jobs.get(owner) && jobs.get(owner).controller)) throw new Error('Another import is in progress. Try again shortly.');
            if (request.id != null && (typeof request.id !== 'string' || !/^[a-f0-9]{32}$/.test(request.id))) throw new Error('Invalid import ID.');
            const credential = request.kind === 'url' ? undefined : token(request.token) || githubSettings().credential;
            const job = { id: request.id || crypto.randomBytes(16).toString('hex'), stage: 'resolving', controller: new AbortController() };
            const input = Object.assign({}, request); delete input.token;
            jobs.set(owner, job); active++;
            run(job, user, input, credential);
            return report(job);
        }
        const job = jobs.get(owner);
        if (!job || job.id !== request.id) {
            if (request.op === 'get') return { stage: 'unavailable', error: 'Import no longer available. Start it again.' };
            throw new Error('Import no longer available. Start it again.');
        }
        if (request.op === 'cancel') {
            if (job.controller) job.controller.abort();
            else if (job.draft) { await uploads.command(user, { op: 'discard', token: job.draft.token }); delete job.draft; job.stage = 'cancelled'; }
        } else if (request.op !== 'get') throw new Error('Invalid import operation.');
        return report(job);
    }
    const expiry = setInterval(() => { for (const [owner, job] of jobs) if (job.finished && Date.now() - job.finished > 1800000) jobs.delete(owner); }, 600000);
    expiry.unref();
    return { command };
}

// Server defaults chosen in the Agents tab, one per served file name. They are database records so a restart
// serves the same files, and each keeps the chosen file's hash so a file changed on disk is never served.
function CreateAgentBuildDefaults(parent, catalog) {
    let pending = new Map(), active = new Map(), problems = [];
    function records() { return new Promise((resolve, reject) => parent.db.GetAllType('agentbuilddefault', (err, docs) => err ? reject(err) : resolve(docs || []))); }
    async function load() {
        const next = new Map(), errors = [];
        for (const record of await records()) {
            if (!record || (typeof record.filename !== 'string') || (record._id !== 'abdf' + record.filename)) continue;
            try {
                if (!catalog.types(record.filename).length) throw new Error('no agent type uses this file name.');
                const chosen = await catalog.resolve(record.build, record.file);
                if ((chosen.file.served !== record.filename) || (chosen.file.sha384 !== record.sha384)) throw new Error('the file no longer matches the one that was chosen.');
                next.set(record.filename, { path: chosen.path, filename: record.filename, build: record.build, file: record.file, sha384: record.sha384, name: chosen.build.name, kind: chosen.build.kind, repository: chosen.build.repository, sourceUrl: chosen.build.sourceUrl, appliedAt: record.appliedAt });
            } catch (ex) { errors.push('The server default ' + record.filename + ' from build ' + record.build + ' is not used: ' + ex.message); }
        }
        pending = next; problems = errors;
        return errors.slice();
    }
    // Like the default release files, the paths only change at the start of a signing pass, so signing and
    // the agent table always see the same files.
    function activate() {
        const same = (pending.size === active.size) && Array.from(pending).every(([name, entry]) => active.has(name) && (active.get(name).path === entry.path) && (active.get(name).sha384 === entry.sha384));
        active = pending;
        return !same;
    }
    function sourcePath(name) { const entry = active.get(name); return entry ? entry.path : null; }
    function info(name) {
        const entry = active.get(name);
        return entry ? { build: entry.build, file: entry.file, name: entry.name, kind: entry.kind, repository: entry.repository, sourceUrl: entry.sourceUrl } : null;
    }
    function folders() { return new Set(Array.from(pending.values()).concat(Array.from(active.values())).map(entry => entry.build)); }
    function write(record) { return new Promise((resolve, reject) => parent.db.Set(record, err => err ? reject(err) : resolve())); }
    function erase(id) { return new Promise((resolve, reject) => parent.db.Remove(id, err => err ? reject(err) : resolve())); }
    async function set(user, build, files) {
        for (const file of files) await write({ _id: 'abdf' + file.served, type: 'agentbuilddefault', domain: '', filename: file.served, build: build.id, file: file.filename, size: file.size, sha384: file.sha384, appliedAt: new Date().toISOString(), appliedBy: user._id });
    }
    async function clear(filenames) { for (const filename of filenames) await erase('abdf' + filename); }
    return { load, activate, sourcePath, info, folders, set, clear, entries: () => Array.from(pending.values()), problems: () => problems.slice() };
}

// Agents tab commands. Server defaults are shared by every domain, so only full administrators of the default domain manage them.
function CreateAgentBuildAdmin(parent, catalog, defaults) {
    const uploads = CreateAgentBuildUpload(parent, catalog);
    const imports = CreateAgentBuildImport(parent, uploads);
    let changing = null, retrying = null, retryError = null;
    function allowed(domain, user, loginToken) {
        if (!user || (domain.id !== '') || (user.domain !== '') || (user.siteadmin !== 0xFFFFFFFF) || loginToken) throw new Error('Access denied');
    }
    function event(user, msg) {
        try { parent.DispatchEvent(['*', user._id], parent, { etype: 'server', action: 'agentbuildcatalog', domain: '', userid: user._id, username: user.name, msg }); } catch (ex) { parent.debug('agentupdate', ex.message); }
    }
    // One change at a time: each reloads the defaults and signs the agents again before the next one starts.
    async function change(work, force) {
        writable();
        if (changing) throw new Error('Another change to the agent defaults is in progress. Try again when it finishes.');
        changing = (async function () {
            try { return await work(); }
            finally {
                for (const problem of await defaults.load().catch(ex => ['Unable to read the server default agents: ' + ex.message])) parent.debug('agentupdate', problem);
                await new Promise(resolve => parent.activateAgentDefaults(resolve, force));
            }
        })();
        try { return await changing; } finally { changing = null; }
    }
    // The served table, with where each file came from. Ids above 10000 share a file with one below,
    // apart from the universal macOS agent.
    function current() {
        const table = parent.meshAgentBinaries || {}, rows = [], folder = path.join(parent.datapath, 'agents');
        for (const id of Object.keys(table).map(Number).sort((a, b) => a - b)) {
            const agent = table[id];
            if (((id >= 10000) && (id !== 10005)) || (agent.base != null)) continue;
            const override = path.dirname(path.resolve(agent.path)) === path.resolve(folder), chosen = !override && defaults.info(agent.localname);
            const source = override ? 'folder' : (chosen ? 'build' : (agent.release ? 'release' : 'other'));
            rows.push({ id, name: agent.desc, filename: agent.localname, size: agent.size, agentHash: agent.hashhex, source, sourceIs: { [source]: true }, signed: path.dirname(path.resolve(agent.path)) === path.resolve(parent.datapath, 'signedagents'), release: agent.release || null, build: chosen || null, reports: agent.platform !== 'android' });
        }
        return rows;
    }
    async function list() {
        const catalogList = await catalog.list(), chosen = defaults.entries(), rows = current();
        const overrides = rows.filter(row => row.source === 'folder').map(row => row.filename);
        for (const build of catalogList.builds) {
            for (const file of build.files) {
                const entry = chosen.find(x => (x.build === build.id) && (x.file === file.filename));
                if (entry) { file.serverDefault = { overridden: overrides.includes(entry.filename) }; build.serverDefault = true; }
                file.type = file.ids.length ? parent.meshAgentsArchitectureNumbers[file.ids[0]].desc : null;
                file.stateIs = { [file.state]: true };
            }
            build.kindIs = { [build.kind]: true };
            if (build.channel) build.channelIs = { [build.channel.replace('-', '')]: true };
        }
        // Server defaults first, then newest. Release folders without a date sort by name.
        catalogList.builds.sort((a, b) => ((b.serverDefault ? 1 : 0) - (a.serverDefault ? 1 : 0)) || ((Date.parse(b.date) || 0) - (Date.parse(a.date) || 0)) || b.name.localeCompare(a.name));
        return { defaults: rows, builds: catalogList.builds, errors: catalogList.errors.concat(defaults.problems()), downloads: parent.agentDefaults ? parent.agentDefaults.status() : null,
            overrideFolder: rows.some(row => row.source === 'folder') ? path.join(path.basename(parent.datapath), 'agents') : null, readOnly: !!parent.multiServer };
    }
    async function setDefault(user, request) {
        const build = await catalog.read(request.build);
        if (!build) throw new Error('Build is unavailable');
        const names = Array.isArray(request.filenames) ? request.filenames.filter(name => typeof name === 'string') : null;
        const files = build.files.filter(file => file.usable && ((names == null) || names.includes(file.filename)));
        if (!files.length) throw new Error('No matching verified files in this build.');
        const served = new Set();
        for (const file of files) { if (served.has(file.served)) throw new Error('This build has more than one file for ' + file.served + '. Choose one file.'); served.add(file.served); }
        await change(() => defaults.set(user, build, files));
        event(user, 'Set server default agent' + (files.length > 1 ? 's' : '') + ' from build ' + build.name + ': ' + files.map(file => file.served).join(', '));
        return { changed: true, files: files.map(file => file.served) };
    }
    async function clearDefault(user, request) {
        const chosen = defaults.entries().filter(entry => ((request.build == null) || (entry.build === request.build)) && ((request.filename == null) || (entry.filename === request.filename)));
        if (!chosen.length) throw new Error('This file is not a server default.');
        await change(() => defaults.clear(chosen.map(entry => entry.filename)));
        event(user, 'Cleared server default agent' + (chosen.length > 1 ? 's' : '') + ': ' + chosen.map(entry => entry.filename).join(', '));
        return { changed: true };
    }
    async function remove(user, request) {
        const build = await catalog.read(request.build);
        if (!build || (build.kind !== 'custom')) throw new Error('Only uploaded and imported builds can be removed.');
        const chosen = defaults.entries().filter(entry => entry.build === build.id);
        if (chosen.length && (request.confirmDefault !== true)) throw new Error('This build supplies a server default. Confirm that removing it also clears its server defaults.');
        await change(async function () {
            await defaults.clear(chosen.map(entry => entry.filename));
            await catalog.remove(build.id);
        });
        event(user, 'Removed agent build ' + build.name);
        return { changed: true };
    }
    // An agents folder file keeps precedence over everything else, so the only way back to the release or the
    // chosen build is to move it out of the way. It is renamed, not deleted.
    async function disableOverride(user, request) {
        const type = Number.isInteger(request.agentId) && parent.meshAgentsArchitectureNumbers[request.agentId];
        if (!type || !type.localname) throw new Error('Invalid agent type');
        let renamed;
        await change(async function () {
            const filename = path.join(parent.datapath, 'agents', type.localname), stat = await fs.promises.lstat(filename).catch(() => null);
            if (!stat || !stat.isFile()) throw new Error('This agent type has no file in the agents folder.');
            let target = filename + '.disabled';
            for (let i = 1; await fs.promises.lstat(target).then(() => true, () => false); i++) target = filename + '.disabled.' + i;
            await fs.promises.rename(filename, target);
            renamed = path.basename(target);
        }, true);
        event(user, 'Stopped using agents folder file ' + type.localname);
        return { changed: true, renamed };
    }
    async function downloads(user, request) {
        const agentDefaults = parent.agentDefaults;
        if (!agentDefaults) throw new Error('Default agent downloads are unavailable.');
        if (request.op === 'updates') { agentDefaults.checkUpdates().catch(() => {}); event(user, 'Checking for agent releases'); }
        else if (request.op === 'retry') {
            if (!retrying && !agentDefaults.status().busy) {
                retryError = null;
                // A file already in the catalog with the pinned hash saves the download.
                retrying = (async function () {
                    const files = [], pins = agentDefaults.status().files;
                    for (const build of (await catalog.list()).builds) for (const file of build.files) {
                        if (file.usable && pins.some(pin => (pin.sha384 === file.sha384) && (pin.size === file.size))) files.push({ path: path.join(catalog.root, build.id, file.filename), size: file.size, sha384: file.sha384 });
                    }
                    await agentDefaults.prepare(files);
                })().catch(ex => { retryError = ex.message; }).finally(() => { retrying = null; });
                event(user, 'Checking default agent downloads');
            }
        } else if (request.op !== 'status') throw new Error('Invalid operation');
        const status = agentDefaults.status();
        return Object.assign(status, { busy: !!retrying || status.busy, error: retryError });
    }
    // Builds live on this server's disk and defaults are shared through the database, so a peer could be told
    // to serve a file only another peer has.
    function writable() { if (parent.multiServer) throw new Error('Agent builds cannot be changed on peered servers.'); }
    async function command(domain, user, request, loginToken) {
        allowed(domain, user, loginToken);
        if (request.area === 'defaults') return downloads(user, request);
        if (request.area === 'import') { if (request.op !== 'settings') writable(); return imports.command(user, request); }
        if (request.area === 'upload') {
            writable();
            const result = await uploads.command(user, request);
            if (result.added && result.name) event(user, 'Added agent build ' + result.name);
            return result;
        }
        if (request.area !== 'catalog') throw new Error('Invalid operation');
        if (request.op === 'list') return list();
        if (request.op === 'setdefault') return setDefault(user, request);
        if (request.op === 'cleardefault') return clearDefault(user, request);
        if (request.op === 'remove') return remove(user, request);
        if (request.op === 'disableoverride') return disableOverride(user, request);
        throw new Error('Invalid operation');
    }
    async function receive(domain, user, req) {
        allowed(domain, user, req.session && req.session.loginToken);
        writable();
        return uploads.receive(user, req);
    }
    return { command, receive, list };
}

module.exports = { CreateAgentDefaults, CreateAgentReleaseUpdates, CreateAgentCatalog, CreateAgentBuildDefaults, CreateAgentBuildAdmin, CreateAgentBuildUpload, CreateAgentBuildImport, httpsDownloads, binary, archive };
