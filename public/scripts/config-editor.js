/**
* @description MeshCentral web configuration editor. Shows config.json as check boxes, drop down lists and text boxes
*              built from meshcentral-config-schema.json. Opened from the "My Server" tab when "webConfigEditor": true is set.
* @license Apache-2.0
* @version v0.0.1
*/

/*jshint esversion: 6 */

var ConfigEditor = (function () {
    'use strict';

    var server = null;      // meshserver object used to send commands
    var schema = null;      // Parsed meshcentral-config-schema.json
    var fileName = 'config.json';
    var fileHash = null;    // Hash of config.json when it was loaded, the server refuses to save if the file changed since
    var readOnly = null;    // Reason the file can't be saved, or null
    var original = null;    // config.json as loaded, parsed
    var config = null;      // Working copy being edited
    var indent = 2;         // Indentation used by the loaded file, kept when saving
    var section = null;     // Selected section, { kind: 'section', key } or { kind: 'domain', key } or 'raw' or 'review'
    var searchText = '';
    var onlySet = false;    // Only show values that are present in config.json
    var invalid = {};       // Fields with a value that can't be used, path -> message
    var root = null;        // Modal DOM element
    var saving = false;
    var pendingRestart = false; // config.json on disk is newer than the running server, a restart is needed to use it

    // Sections shown on the left, in this order. Domains are listed after domaindefaults.
    var SECTIONS = [
        { key: 'settings', title: 'Server settings' },
        { key: 'domaindefaults', title: 'All domains (defaults)' }, // Listed at the top of the Domains part of the menu
        { key: 'domains' },
        { key: 'letsEncrypt', title: "Let's Encrypt" },
        { key: 'smtp', title: 'SMTP email' },
        { key: 'sendgrid', title: 'SendGrid email' },
        { key: 'sendmail', title: 'Sendmail email' },
        { key: 'sms', title: 'SMS' },
        { key: 'messaging', title: 'Messaging' },
        { key: 'peers', title: 'Server peering' }
    ];

    //
    // Helpers
    //

    function el(tag, attrs, children) {
        var e = document.createElement(tag);
        if (attrs) {
            for (var i in attrs) {
                if (attrs[i] == null) continue;
                if (i == 'text') { e.textContent = attrs[i]; }
                else if (i == 'cls') { e.className = attrs[i]; }
                else if (i.substring(0, 2) == 'on') { e.addEventListener(i.substring(2), attrs[i]); }
                else if (i == 'checked' || i == 'disabled' || i == 'value' || i == 'open' || i == 'selected') { e[i] = attrs[i]; }
                else { e.setAttribute(i, attrs[i]); }
            }
        }
        if (children) { for (var j = 0; j < children.length; j++) { if (children[j] == null) continue; e.appendChild((typeof children[j] == 'string') ? document.createTextNode(children[j]) : children[j]); } }
        return e;
    }

    function clone(x) { return (x === undefined) ? undefined : JSON.parse(JSON.stringify(x)); }
    function isObj(x) { return (x != null) && (typeof x == 'object') && !Array.isArray(x); }
    function same(a, b) { return JSON.stringify(a) === JSON.stringify(b); }
    function pathId(path) { return path.join('\u0001'); }
    function pathText(path) { return path.map(function (p) { return (p === '') ? '(main domain)' : p; }).join(' › '); }
    function domainTitle(d) { return (d === '') ? 'Main domain' : d; }
    function domainNames() {
        var domains = getAt(config, ['domains']);
        var names = isObj(domains) ? Object.keys(domains).filter(function (d) { return d[0] != '_'; }) : [];
        if (names.indexOf('') < 0) { names.unshift(''); }
        return names;
    }

    // MeshCentral copies each top level key of "domaindefaults" into every domain that does not set that key itself,
    // when the server starts. Whole values are copied, objects are not merged.
    // For a domain setting that the domain leaves unset, returns { value } from domaindefaults, or null.
    // With evenIfSet, also for a key the domain sets itself: the value it would get by going back to Inherit.
    function inheritedFrom(path, evenIfSet) {
        if (path[0] !== 'domains' || path.length < 3) return null;
        if (hasAt(config, path.slice(0, 3)) && !(evenIfSet && path.length == 3)) return null; // The domain sets this key (or the object it is in) itself
        var dpath = ['domaindefaults'].concat(path.slice(2));
        if (!hasAt(config, dpath)) return null;
        return { value: getAt(config, dpath) };
    }

    // For a domaindefaults setting, the domains that set the key themselves and so don't use the default
    function overriddenBy(path) {
        if (path[0] !== 'domaindefaults' || path.length < 2) return [];
        return domainNames().filter(function (d) { return hasAt(config, ['domains', d, path[1]]); });
    }

    // Schema with the default replaced by the inherited value, so controls show what the domain really gets
    function withInherited(s, path) {
        var inh = inheritedFrom(path, true);
        if (inh == null) return s;
        var c = {}; for (var k in s) { c[k] = s[k]; }
        c['default'] = inh.value; c['x-inherited'] = true;
        return c;
    }

    // Keys in config.json are not case sensitive, MeshCentral lower cases them when loading. Find the key as it's spelled in the file.
    function findKey(obj, name) {
        if (!isObj(obj)) return null;
        if (Object.prototype.hasOwnProperty.call(obj, name)) return name;
        var lname = name.toLowerCase();
        for (var k in obj) { if (k.toLowerCase() == lname) return k; }
        return null;
    }

    function getAt(obj, path) {
        for (var i = 0; i < path.length; i++) {
            var k = findKey(obj, path[i]);
            if (k == null) return undefined;
            obj = obj[k];
        }
        return obj;
    }

    function hasAt(obj, path) {
        for (var i = 0; i < path.length; i++) {
            var k = findKey(obj, path[i]);
            if (k == null) return false;
            obj = obj[k];
        }
        return true;
    }

    function setAt(obj, path, value) {
        for (var i = 0; i < path.length - 1; i++) {
            var k = findKey(obj, path[i]);
            if (k == null || !isObj(obj[k])) { if (k == null) { k = path[i]; } obj[k] = {}; }
            obj = obj[k];
        }
        var last = findKey(obj, path[path.length - 1]);
        obj[(last == null) ? path[path.length - 1] : last] = value;
    }

    function deleteAt(obj, path) {
        var parents = [obj];
        for (var i = 0; i < path.length - 1; i++) {
            var k = findKey(obj, path[i]);
            if (k == null || !isObj(obj[k])) return;
            obj = obj[k]; parents.push(obj);
        }
        var last = findKey(obj, path[path.length - 1]);
        if (last != null) { delete obj[last]; }
        // Remove objects this editor created that are now empty, so unsetting a value leaves the file as it was
        for (var j = path.length - 1; j > 0; j--) {
            var sub = path.slice(0, j);
            var v = getAt(config, sub);
            if (isObj(v) && (Object.keys(v).length == 0) && !hasAt(original, sub)) { deleteAt(config, sub); } else { break; }
        }
    }

    // Rename a key keeping its place in the object, used to turn "_key" into "key"
    function renameKey(obj, from, to) {
        var copy = {};
        for (var k in obj) { copy[(k == from) ? to : k] = obj[k]; }
        for (var k2 in obj) { delete obj[k2]; }
        for (var k3 in copy) { obj[k3] = copy[k3]; }
    }

    //
    // Schema
    //

    function resolve(s) {
        var guard = 0;
        while (s && s.$ref && (guard++ < 10)) {
            var parts = s.$ref.replace(/^#\//, '').split('/');
            var r = schema;
            for (var i = 0; i < parts.length && r; i++) { r = r[parts[i].replace(/~1/g, '/').replace(/~0/g, '~')]; }
            s = r;
        }
        return s || {};
    }

    function typesOf(s) {
        if (s.type == null) {
            if (s.properties || s.oneOf || s.anyOf) return ['object'];
            if (s.enum) return [typeof s.enum[0] == 'number' ? 'integer' : 'string'];
            return [];
        }
        return Array.isArray(s.type) ? s.type.slice() : [s.type];
    }

    // Variants of an object, for "oneOf" lists of objects (like sms). Variants are told apart by a property with a single allowed value.
    function variantsOf(s) {
        var list = s.oneOf || s.anyOf;
        if (!Array.isArray(list) || list.length < 2) return null;
        var variants = list.map(resolve);
        if (!variants.every(function (v) { return v.properties; })) return null;
        var names = Object.keys(variants[0].properties);
        for (var i = 0; i < names.length; i++) {
            var tag = names[i], values = [];
            for (var j = 0; j < variants.length; j++) {
                var p = variants[j].properties[tag];
                if (!p) break;
                if (p.const != null) values.push(p.const);
                else if (Array.isArray(p.enum) && p.enum.length == 1) values.push(p.enum[0]);
                else break;
            }
            if (values.length == variants.length) return { tag: tag, values: values, schemas: variants };
        }
        return null;
    }

    function valueType(v) {
        if (v === null) return 'null';
        if (Array.isArray(v)) return 'array';
        if (typeof v == 'number') return (Math.floor(v) === v) ? 'integer' : 'number';
        return typeof v;
    }

    function typeMatches(t, v) {
        var vt = valueType(v);
        if (t == vt) return true;
        if (t == 'number' && vt == 'integer') return true;
        return false;
    }

    function isSimpleItems(s) {
        var items = resolve(s.items || {});
        var t = typesOf(items);
        return (t.length == 0) || ((t.length == 1) && (t[0] == 'string' || t[0] == 'integer' || t[0] == 'number'));
    }

    // Pick the control used for one schema type: bool, enum, text, number, list, multi, object, json
    function kindFor(s, t) {
        if (t == 'boolean') return 'bool';
        if (t == 'string' || t == 'integer' || t == 'number') {
            if (Array.isArray(s.enum)) return 'enum';
            return (t == 'string') ? 'text' : 'number';
        }
        if (t == 'array') {
            var items = resolve(s.items || {});
            if (Array.isArray(items.enum)) return 'multi';
            return isSimpleItems(s) ? 'list' : 'json';
        }
        if (t == 'object') {
            if (s.properties) return 'object';
            if (variantsOf(s)) return 'variant';
            return 'json';
        }
        return 'json';
    }

    //
    // Loading and saving
    //

    function open(meshserver) {
        server = meshserver;
        if (root == null) { build(); }
        root.style.display = 'flex';
        document.body.style.overflow = 'hidden';
        applyTheme();
        setBody([el('div', { cls: 'mce-message', text: 'Loading configuration...' })]);
        setStatus('');
        server.send({ action: 'configeditor', sub: 'load' });
        return false;
    }

    function close(force) {
        if (!force && isDirty() && !confirm('Close without saving your changes?')) return;
        root.style.display = 'none';
        document.body.style.overflow = '';
    }

    function onMessage(message) {
        if (root == null || root.style.display == 'none') return;
        if (message.sub == 'load') { onLoad(message); }
        else if (message.sub == 'save') { onSaved(message); }
        else if (message.sub == 'restart') {
            setBody([el('div', { cls: 'mce-message' }, [el('h3', { text: 'The server is restarting' }), el('p', { text: 'This page reconnects once the server is back. If it does not come back, check the server log: config.json may have a setting the server could not use. A copy of the previous config.json is in meshcentral-data/config-backups.' })])]);
            setFooter([button('Close', function () { close(true); })]);
        }
    }

    function onLoad(m) {
        if (m.err) { setBody([el('div', { cls: 'mce-message mce-error', text: m.err })]); setFooter([button('Close', function () { close(true); })]); return; }
        schema = JSON.parse(m.schema);
        fileName = m.file || 'config.json';
        fileHash = m.hash;
        readOnly = m.readonly || null;
        pendingRestart = (m.restartNeeded === true);
        invalid = {};
        var match = /\n([ \t]+)\S/.exec(m.text || '');
        indent = match ? ((match[1][0] == '\t') ? '\t' : match[1].length) : 2;
        Q('mce-title').textContent = 'Edit server configuration (' + fileName + ')';
        if (!m.text) {
            original = {};
        } else {
            try { original = JSON.parse(m.text); } catch (ex) {
                // Can't build the form from a file that does not parse, offer the raw text
                original = null; config = null;
                section = 'raw';
                renderRaw(m.text, 'config.json is not valid JSON, fix it here first: ' + ex.message);
                return;
            }
        }
        if (!isObj(original)) { original = {}; }
        config = clone(original);
        if (section == null || typeof section == 'string') { section = { kind: 'section', key: 'settings' }; }
        render();
        if (pendingRestart && !readOnly) {
            showNotice([el('span', { text: fileName + ' was changed after the server started, so the running server is not using those changes yet. ' }), button('Restart server', restartServer, 'mce-small')]);
        }
    }

    function onSaved(m) {
        saving = false;
        if (m.err) {
            var items = [el('p', { cls: 'mce-error', text: m.err })];
            if (m.errors) { items.push(el('ul', null, m.errors.map(function (e) { return el('li', { text: e }); }))); }
            if (m.changed) { items.push(el('p', null, [button('Reload from server', function () { open(server); })])); }
            setStatus('');
            showNotice(items);
            render();
            return;
        }
        original = clone(config);
        pendingRestart = true;
        fileHash = m.hash;
        section = { kind: 'section', key: 'settings' };
        setBody([el('div', { cls: 'mce-message' }, [
            el('h3', { text: 'Configuration saved' }),
            el('p', { text: (m.backup ? ('The previous file was copied to meshcentral-data/' + m.backup + '. ') : '') + 'Most settings only take effect when the server restarts.' }),
            el('p', null, [button('Restart server now', restartServer, 'mce-primary'), ' ', button('Keep editing', function () { render(); })])
        ])]);
        setFooter([button('Close', function () { close(true); })]);
        setStatus('');
    }

    function restartServer() {
        if (!confirm('Restart the MeshCentral server now? Everyone connected, including devices, will be disconnected for a moment.')) return;
        server.send({ action: 'configeditor', sub: 'restart' });
    }

    function serialize(obj) { return JSON.stringify(obj, null, indent) + '\n'; }

    function isDirty() { return (config != null) && (original != null) && !same(config, original); }

    function save() {
        if (saving || readOnly) return;
        if (section == 'raw' && !leaveRaw()) return; // Stay on the JSON page while its text does not parse
        var errs = Object.keys(invalid);
        if (errs.length > 0) { section = 'review'; render(); return; }
        if (!isDirty()) return;
        var warnings = checkWarnings();
        if (warnings.length > 0 && !confirm(warnings.join('\n\n') + '\n\nSave anyway?')) return;
        saving = true;
        setStatus('Saving...');
        server.send({ action: 'configeditor', sub: 'save', text: serialize(config), hash: fileHash });
    }

    // Things worth a second look before saving, they don't stop the save
    function checkWarnings() {
        var w = [];
        if (getAt(config, ['settings', 'webConfigEditor']) !== true) { w.push('"webConfigEditor" is no longer true. After a restart this editor is turned off and config.json has to be edited by hand to turn it back on.'); }
        var domains = getAt(config, ['domains']);
        if (!isObj(domains) || !Object.prototype.hasOwnProperty.call(domains, '')) { w.push('There is no default domain (""). Full administrators of the default domain are the only ones who can use this editor.'); }
        var port = getAt(config, ['settings', 'port']), oport = getAt(original, ['settings', 'port']);
        if (port !== oport) { w.push('The web port changes from ' + (oport == null ? 'the default' : oport) + ' to ' + (port == null ? 'the default' : port) + '. After a restart the site is reached on the new port.'); }
        var cert = getAt(config, ['settings', 'cert']), ocert = getAt(original, ['settings', 'cert']);
        if (cert !== ocert) { w.push('The server name (cert) changes. Agents and users connect using this name, check that it resolves to this server.'); }
        return w;
    }

    //
    // Layout
    //

    function Q(id) { return document.getElementById(id); }

    function button(text, fn, cls) { return el('button', { type: 'button', cls: 'mce-btn' + (cls ? (' ' + cls) : ''), text: text, onclick: fn }); }

    function build() {
        var style = el('style', { text: CSS });
        root = el('div', { id: 'mce-root', cls: 'mce-root', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'mce-title' }, [
            el('div', { cls: 'mce-panel' }, [
                el('div', { cls: 'mce-header' }, [
                    el('div', { id: 'mce-title', cls: 'mce-title', text: 'Edit server configuration' }),
                    el('input', { id: 'mce-search', cls: 'mce-search', type: 'search', placeholder: 'Search all settings', 'aria-label': 'Search all settings', oninput: function (e) { searchText = e.target.value.trim().toLowerCase(); renderMain(); } }),
                    el('label', { cls: 'mce-onlyset', title: 'Only show the values present in config.json' }, [
                        el('input', { type: 'checkbox', onchange: function (e) { onlySet = e.target.checked; renderMain(); } }), ' Set values only'
                    ]),
                    el('button', { type: 'button', cls: 'mce-close', title: 'Close', 'aria-label': 'Close', text: '✕', onclick: function () { close(false); } })
                ]),
                el('div', { id: 'mce-notice', cls: 'mce-notice', style: 'display:none' }),
                el('div', { cls: 'mce-content' }, [
                    el('div', { id: 'mce-nav', cls: 'mce-nav' }),
                    el('div', { id: 'mce-main', cls: 'mce-main' })
                ]),
                el('div', { cls: 'mce-footer' }, [
                    el('span', { id: 'mce-status', cls: 'mce-status' }),
                    el('span', { id: 'mce-buttons', cls: 'mce-buttons' })
                ])
            ])
        ]);
        root.addEventListener('keydown', function (e) { if (e.key == 'Escape') { e.stopPropagation(); close(false); } });
        root.addEventListener('click', function (e) { if (e.target === root) { close(false); } });
        document.head.appendChild(style);
        document.body.appendChild(root);
    }

    function applyTheme() {
        var dark = document.body.classList.contains('night') || (document.documentElement.getAttribute('data-bs-theme') == 'dark');
        root.classList.toggle('mce-dark', dark);
    }

    function setBody(children) {
        Q('mce-nav').innerHTML = '';
        var main = Q('mce-main'); main.innerHTML = '';
        for (var i = 0; i < children.length; i++) { main.appendChild(children[i]); }
        setFooter([]);
    }

    function setFooter(buttons) {
        var b = Q('mce-buttons'); b.innerHTML = '';
        for (var i = 0; i < buttons.length; i++) { if (buttons[i] == null) continue; b.appendChild(buttons[i]); b.appendChild(document.createTextNode(' ')); }
    }

    function setStatus(text) { Q('mce-status').textContent = text; }

    function showNotice(children) {
        var n = Q('mce-notice'); n.innerHTML = '';
        if (!children || children.length == 0) { n.style.display = 'none'; return; }
        for (var i = 0; i < children.length; i++) { n.appendChild(children[i]); }
        n.appendChild(el('button', { type: 'button', cls: 'mce-close', title: 'Dismiss', 'aria-label': 'Dismiss', text: '✕', onclick: function () { showNotice(null); } }));
        n.style.display = '';
    }

    function render() {
        renderNav();
        renderMain();
        updateFooter();
    }

    function updateFooter() {
        var changes = (config && original) ? diff(original, config, []).length : 0;
        var bad = Object.keys(invalid).length;
        setStatus(readOnly ? readOnly : ((bad > 0) ? (bad + ' value(s) need fixing') : (changes > 0 ? (changes + ' change(s) not saved') : 'No changes')));
        var saveBtn = button('Save', save, 'mce-primary');
        saveBtn.disabled = (readOnly != null) || (changes == 0) || saving;
        if (pendingRestart && !readOnly && changes == 0 && bad == 0) { setStatus('Restart the server to use the saved config.json, the running server still uses the configuration it started with.'); }
        setFooter([
            pendingRestart ? button('Restart server', restartServer, 'mce-restart') : null,
            button('Review changes', function () { section = 'review'; render(); }),
            button('Discard changes', function () { if (confirm('Discard all changes?')) { config = clone(original); invalid = {}; render(); } }),
            saveBtn
        ]);
        // Keep the change counts in the navigation up to date
        var items = Q('mce-nav').querySelectorAll('[data-count-path]');
        for (var i = 0; i < items.length; i++) {
            var p = JSON.parse(items[i].getAttribute('data-count-path'));
            var n = diff(getAt(original, p), getAt(config, p), []).length;
            items[i].textContent = (n > 0) ? String(n) : '';
        }
    }

    function navItem(title, sel, countPath, active) {
        return el('div', { cls: 'mce-navitem' + (active ? ' mce-active' : ''), tabindex: '0', role: 'button', onclick: function () { selectSection(sel); }, onkeydown: function (e) { if (e.key == 'Enter' || e.key == ' ') { e.preventDefault(); selectSection(sel); } } }, [
            el('span', { text: title }),
            countPath ? el('span', { cls: 'mce-count', 'data-count-path': JSON.stringify(countPath) }) : null
        ]);
    }

    function selectSection(sel) {
        if (section == 'raw' && !leaveRaw()) return;
        section = sel;
        if (searchText) { searchText = ''; Q('mce-search').value = ''; }
        render();
        Q('mce-main').scrollTop = 0;
    }

    function isActive(sel) { return (section != null) && (typeof section == 'object') && (typeof sel == 'object') && (section.kind == sel.kind) && (section.key == sel.key); }

    function renderNav() {
        var nav = Q('mce-nav'); nav.innerHTML = '';
        if (config == null) return;
        for (var i = 0; i < SECTIONS.length; i++) {
            var s = SECTIONS[i];
            if (s.key == 'domaindefaults') continue;
            if (s.key == 'domains') {
                nav.appendChild(el('div', { cls: 'mce-navhead', text: 'Domains' }));
                var selDefaults = { kind: 'section', key: 'domaindefaults' };
                var dd = navItem('All domains (defaults)', selDefaults, ['domaindefaults'], isActive(selDefaults));
                dd.title = 'Settings every domain uses unless the domain sets its own value';
                nav.appendChild(dd);
                domainNames().forEach(function (d) {
                    var sel = { kind: 'domain', key: d };
                    var item = navItem(domainTitle(d), sel, ['domains', d], isActive(sel));
                    item.classList.add('mce-navdomain');
                    if (d === '') { item.title = 'The main web site of the server (the "" domain)'; }
                    nav.appendChild(item);
                });
                nav.appendChild(el('div', { cls: 'mce-navitem mce-navadd', tabindex: '0', role: 'button', text: '+ Add domain', onclick: addDomain }));
                nav.appendChild(el('div', { cls: 'mce-navhead', text: 'Other sections' }));
                continue;
            }
            var sel2 = { kind: 'section', key: s.key };
            nav.appendChild(navItem(s.title, sel2, [s.key], isActive(sel2)));
        }
        var extra = unknownKeys(config, schema);
        if (extra.length > 0) { var sel3 = { kind: 'unknown', key: '' }; nav.appendChild(navItem('Not in schema (' + extra.length + ')', sel3, null, isActive(sel3))); }
        nav.appendChild(el('div', { cls: 'mce-navhead', text: 'File' }));
        nav.appendChild(navItem('Edit as JSON', 'raw', null, section == 'raw'));
        nav.appendChild(navItem('Review changes', 'review', null, section == 'review'));
        nav.appendChild(navItem('Templates', 'templates', null, section == 'templates'));
        nav.appendChild(el('div', { cls: 'mce-navitem', tabindex: '0', role: 'button', text: 'Load from a file...', title: 'Open a config.json from this computer in the editor. Nothing is saved until you press Save.', onclick: loadFromFile }));
        nav.appendChild(el('div', { cls: 'mce-navitem', tabindex: '0', role: 'button', text: 'Download config.json', title: 'Save the configuration as it is in the editor, including changes not saved yet', onclick: downloadConfig }));
    }

    function addDomain() {
        var name = prompt('Name of the new domain. The domain is reached at https://server/name/ unless it has its own "dns" name. Letters, digits, - and _ only.');
        if (name == null) return;
        name = name.trim();
        if (!/^[a-zA-Z0-9_\-]+$/.test(name)) { alert('Domain names can only have letters, digits, - and _.'); return; }
        var domains = getAt(config, ['domains']);
        if (isObj(domains) && findKey(domains, name) != null) { alert('There is already a domain called "' + name + '".'); return; }
        if (!isObj(domains)) { setAt(config, ['domains'], {}); domains = getAt(config, ['domains']); }
        domains[name] = {};
        selectSection({ kind: 'domain', key: name });
    }

    function removeDomain(name) {
        if (!confirm('Remove the domain "' + name + '" from config.json? Its users and devices stay in the database but can no longer sign in until the domain is added back.')) return;
        var domains = getAt(config, ['domains']);
        delete domains[name];
        selectSection({ kind: 'domain', key: '' });
    }

    function renderMain() {
        var main = Q('mce-main'); main.innerHTML = '';
        if (config == null) return;
        if (section == 'raw') { renderRaw(serialize(config)); return; }
        if (section == 'review') { renderReview(main); return; }
        if (section == 'templates') { renderTemplates(main); return; }
        var ctx = { filter: searchText, onlySet: onlySet, count: 0 };
        if (searchText) {
            // Search every section
            main.appendChild(el('div', { cls: 'mce-sectiontitle', text: 'Search results for "' + searchText + '"' }));
            forEachSection(function (title, path, s) {
                var box = el('div');
                renderObject(box, s, path, ctx, 0);
                if (box.childNodes.length > 0) { main.appendChild(el('div', { cls: 'mce-resulthead', text: title })); main.appendChild(box); }
            });
            if (ctx.count == 0) { main.appendChild(el('p', { cls: 'mce-muted', text: 'No settings match.' })); }
            return;
        }
        var title, path, s;
        if (section.kind == 'domain') {
            title = (section.key === '') ? 'Main domain' : ('Domain: ' + section.key);
            path = ['domains', section.key];
            s = resolve(schema.properties.domains.additionalProperties);
            var head = el('div', { cls: 'mce-sectiontitle' }, [title]);
            if (section.key !== '') { head.appendChild(el('span', { cls: 'mce-sectionactions' }, [button('Remove domain', function () { removeDomain(section.key); })])); }
            main.appendChild(head);
            main.appendChild(el('div', { cls: 'mce-intro' }, [
                el('p', { text: ((section.key === '') ? 'The main web site of the server (the "" domain in config.json). ' : 'Reached at /' + section.key + '/ unless it has its own dns name. ') + 'Settings set here apply to this domain only and win over All domains (defaults).' }),
                el('p', { text: 'A setting left at Inherit uses the value from All domains (defaults) when that sets one, otherwise the built-in default. The inherited value is shown next to each setting.' })
            ]));
        } else if (section.kind == 'unknown') {
            main.appendChild(el('div', { cls: 'mce-sectiontitle', text: 'Top level keys not in the schema' }));
            main.appendChild(el('p', { cls: 'mce-muted', text: 'These keys are kept as they are. Keys starting with _ are ignored by the server.' }));
            renderUnknown(main, config, [], schema, ctx);
            return;
        } else {
            var def = SECTIONS.filter(function (x) { return x.key == section.key; })[0];
            title = def.title;
            path = [section.key];
            s = resolve(schema.properties[section.key]);
            main.appendChild(el('div', { cls: 'mce-sectiontitle', text: title }));
            if (section.key == 'domaindefaults') {
                var n = domainNames();
                main.appendChild(el('div', { cls: 'mce-intro' }, [
                    el('p', { text: 'Settings here apply to every domain, the ' + n.length + ' existing one' + (n.length == 1 ? '' : 's') + ' (' + n.map(domainTitle).join(', ') + ') and any added later, for each setting the domain does not set itself.' }),
                    el('p', { text: 'A value set on a domain always wins, even Off. When a domain sets its own value, the setting here shows which domains do not use it. Changes take effect after a server restart.' })
                ]));
            } else if (s.description) { main.appendChild(el('p', { cls: 'mce-muted', text: s.description })); }
            var sectionKey = findKey(config, section.key);
            if (sectionKey == null && findKey(config, '_' + section.key) != null) {
                main.appendChild(commentedNotice(config, section.key, function () { render(); }));
            }
        }
        if (s.properties) {
            renderObject(main, s, path, ctx, 0);
        } else {
            main.appendChild(field(s, path, section.key, ctx, 0) || el('span'));
        }
        if (ctx.count == 0 && onlySet) { main.appendChild(el('p', { cls: 'mce-muted', text: 'Nothing in this section is set in config.json.' })); }
    }

    function forEachSection(fn) {
        for (var i = 0; i < SECTIONS.length; i++) {
            var s = SECTIONS[i];
            if (s.key == 'domaindefaults') continue;
            if (s.key == 'domains') {
                var ds = resolve(schema.properties.domains.additionalProperties);
                fn('All domains (defaults), used by every domain that does not set its own value', ['domaindefaults'], ds);
                var names = domainNames();
                for (var j = 0; j < names.length; j++) { fn(((names[j] === '') ? 'Main domain' : ('Domain: ' + names[j])) + ', wins over All domains', ['domains', names[j]], ds); }
                continue;
            }
            fn(s.title, [s.key], resolve(schema.properties[s.key]));
        }
    }

    // Value of "_name" when "name" is not set, so the editor can show settings that are commented out
    function commentedNotice(parent, name, after) {
        var ckey = findKey(parent, '_' + name);
        return el('div', { cls: 'mce-commented' }, [
            el('span', { text: 'Commented out in config.json: ' }),
            el('code', { text: preview(parent[ckey]) }),
            ' ',
            button('Turn on', function () { renameKey(parent, ckey, ckey.substring(1)); changed(); after(); }, 'mce-small')
        ]);
    }

    function preview(v) {
        var t = JSON.stringify(v);
        if (t === undefined) return '';
        return (t.length > 120) ? (t.substring(0, 117) + '...') : t;
    }

    // Names of the settings inside a value that can be an object or something else (like autoTags), so a search
    // finds them. Plain groups are searched setting by setting instead.
    function nestedNames(s, depth) {
        if (depth > 4 || (depth == 0 && isGroup(s))) return '';
        var out = [];
        var add = function (x) { x = resolve(x); for (var k in (x.properties || {})) { out.push(k); out.push(nestedNames(resolve(x.properties[k]), depth + 1)); } if (x.items) { out.push(nestedNames(resolve(x.items), depth + 1)); } };
        add(s);
        (s.oneOf || s.anyOf || []).forEach(add);
        return out.join(' ');
    }

    function matchesFilter(name, s, path, ctx) {
        if (ctx.onlySet && !hasAt(config, path) && !hasAt(original, path)) return false;
        if (!ctx.filter) return true;
        var hay = (name + ' ' + (s.description || '') + ' ' + pathText(path) + ' ' + nestedNames(s, 0)).toLowerCase();
        return hay.indexOf(ctx.filter) >= 0;
    }

    // Does anything inside this object match the filter? Used to hide empty groups while searching.
    function objectHasMatch(s, path, ctx, depth) {
        if (depth > 8 || !s.properties) return false;
        for (var k in s.properties) {
            var ps = resolve(s.properties[k]);
            var p = path.concat([k]);
            if (matchesFilter(k, ps, p, ctx)) return true;
            if (ps.properties && objectHasMatch(ps, p, ctx, depth + 1)) return true;
        }
        if (ctx.onlySet || ctx.filter) {
            var obj = getAt(config, path);
            var extra = isObj(obj) ? unknownKeys(obj, s) : [];
            for (var i = 0; i < extra.length; i++) { if (!ctx.filter || extra[i].toLowerCase().indexOf(ctx.filter) >= 0) return true; }
        }
        return false;
    }

    function renderObject(container, s, path, ctx, depth) {
        var names = Object.keys(s.properties || {});
        // Plain values first, then groups, each in schema order
        var simple = [], groups = [];
        names.forEach(function (k) { var ps = resolve(s.properties[k]); (isGroup(ps) ? groups : simple).push(k); });
        simple.concat(groups).forEach(function (k) {
            var f = field(resolve(s.properties[k]), path.concat([k]), k, ctx, depth);
            if (f) { container.appendChild(f); }
        });
        var obj = getAt(config, path);
        if (isObj(obj)) { renderUnknown(container, obj, path, s, ctx); }
    }

    function isGroup(s) { var t = typesOf(s); return (t.length == 1) && (t[0] == 'object') && !!s.properties; }

    // Keys in config.json that the schema does not list. "_key" is not unknown when "key" is in the schema.
    function unknownKeys(obj, s) {
        if (!isObj(obj)) return [];
        var known = {};
        for (var k in (s.properties || {})) { known[k.toLowerCase()] = true; }
        return Object.keys(obj).filter(function (k) {
            var l = k.toLowerCase();
            if (known[l]) return false;
            if (l[0] == '_' && known[l.replace(/^_+/, '')]) return false;
            if (l == '$schema' || l.substring(0, 2) == '__') return false; // $schema and __comment__ keys
            if (s === schema && l == 'domains') return false;
            return true;
        });
    }

    function renderUnknown(container, obj, path, s, ctx) {
        var keys = unknownKeys(obj, s);
        if (s.additionalProperties && typeof s.additionalProperties == 'object') return; // Maps are edited as JSON by their parent field
        if (ctx.filter) { keys = keys.filter(function (k) { return k.toLowerCase().indexOf(ctx.filter) >= 0; }); }
        if (keys.length == 0) return;
        var box = el('details', { cls: 'mce-group mce-unknown', open: true }, [el('summary', { text: 'Not in the schema (' + keys.length + ')' })]);
        box.appendChild(el('p', { cls: 'mce-muted', text: 'The schema does not describe these keys. They may be misspelled, come from a plugin, or be newer than this schema. Keys starting with _ are ignored by the server.' }));
        keys.forEach(function (k) {
            ctx.count++;
            var p = path.concat([k]);
            var row = jsonControl(p, {}, k);
            var del = button('Remove', function () { deleteAt(config, p); changed(); renderMain(); }, 'mce-small');
            box.appendChild(el('div', { cls: 'mce-field' }, [el('div', { cls: 'mce-label' }, [el('code', { text: k }), ' ', del]), row]));
        });
        container.appendChild(box);
    }

    //
    // Fields
    //

    function field(s, path, name, ctx, depth) {
        var types = typesOf(s);
        var value = getAt(config, path);
        var isSet = (value !== undefined);

        // Objects with their own properties become a group, unless they can also be a plain value
        if (types.length == 1 && types[0] == 'object' && s.properties) {
            var selfMatch = matchesFilter(name, s, path, ctx) && !ctx.onlySet && ctx.filter;
            if ((ctx.filter || ctx.onlySet) && !selfMatch && !objectHasMatch(s, path, ctx, 0)) return null;
            if (isSet && !isObj(value)) { return plainField(s, path, name, ['json'], ctx, 'This value should be an object.'); }
            var group = el('details', { cls: 'mce-group', open: (depth == 0 && (isSet || !!ctx.filter || ctx.onlySet)) || !!ctx.filter || ctx.onlySet }, [
                el('summary', null, [el('code', { text: name }), isSet ? el('span', { cls: 'mce-badge', text: 'set' }) : null, s.description ? el('span', { cls: 'mce-summarydesc', text: ' — ' + firstSentence(s.description) }) : null])
            ]);
            if (s.description && s.description.length > firstSentence(s.description).length) { group.appendChild(el('p', { cls: 'mce-muted', text: s.description.substring(firstSentence(s.description).length).trim() })); }
            var parent = getAt(config, path.slice(0, -1));
            if (!isSet && isObj(parent) && findKey(parent, '_' + name) != null) { group.appendChild(commentedNotice(parent, name, renderMain)); }
            if (path[0] === 'domains' && path.length == 3 && hasAt(config, ['domaindefaults', name])) {
                // MeshCentral copies the whole object from domaindefaults or none of it, the two are never combined
                var dval = getAt(config, ['domaindefaults', name]);
                if (!isSet) {
                    group.querySelector('summary').appendChild(el('span', { cls: 'mce-inherit', text: ' inherited from All domains' }));
                    group.appendChild(el('div', { cls: 'mce-warn' }, [
                        el('span', { text: 'This domain uses ' + name + ' from All domains (defaults) as a whole. Setting anything below gives the domain its own ' + name + ' with only what is set here, the values from All domains are not combined with it. ' }),
                        button('Copy from All domains', function () { setAt(config, path, clone(dval)); changed(); renderMain(); }, 'mce-small')
                    ]));
                } else {
                    group.appendChild(el('div', { cls: 'mce-warn', text: 'This domain sets its own ' + name + ', so ' + name + ' from All domains (defaults) is not used at all. Anything not set here uses the built-in default, not the value from All domains.' }));
                }
            }
            var overGroup = overriddenBy(path);
            if (path.length == 2 && overGroup.length > 0) { group.appendChild(el('div', { cls: 'mce-warn', text: 'Not used by ' + overGroup.map(domainTitle).join(', ') + ': ' + ((overGroup.length == 1) ? 'that domain sets' : 'those domains set') + ' its own ' + name + '.' })); }
            var inner = el('div', { cls: 'mce-groupbody' });
            var subctx = { filter: selfMatch ? '' : ctx.filter, onlySet: ctx.onlySet, count: 0 };
            // Build the body when the group is first opened, there are hundreds of settings
            var fill = function () { if (inner.getAttribute('data-filled')) return; inner.setAttribute('data-filled', '1'); renderObject(inner, s, path, subctx, depth + 1); };
            if (group.open) { fill(); ctx.count += subctx.count; } else { group.addEventListener('toggle', function () { if (group.open) fill(); }); ctx.count++; }
            group.appendChild(inner);
            if (isSet) { group.querySelector('summary').appendChild(resetButton(path, true)); }
            return group;
        }

        if (!matchesFilter(name, s, path, ctx)) return null;
        ctx.count++;
        return plainField(s, path, name, types, ctx, null);
    }

    // Secrets the administrator makes up, so the editor can fill in a random one. Passwords and keys given by another
    // service (SMTP, OAuth, API keys...) are not listed, a random value would not work there.
    var GENERATORS = [
        { path: ['settings', 'sessionKey'], length: 48, warning: 'Changing the session key signs everyone out.' },
        { path: ['settings', 'dbEncryptKey'], length: 48, warning: 'Changing this key on an existing NeDB database makes it unreadable. Only set it on a new server, or follow the MeshCentral guide for changing it.' },
        { path: ['settings', 'dbRecordsEncryptKey'], length: 48, warning: 'Records already encrypted with the old key can no longer be read unless the old key is kept in dbRecordsDecryptKey.' },
        { path: ['settings', 'localDiscovery', 'key'], length: 32, warning: 'Agents and tools using the old key can no longer find the server on the LAN.' },
        { path: ['settings', 'autoBackup', 'zipPassword'], length: 32, warning: 'Backups already made keep the old password, save it somewhere first.' },
        { path: ['domains', '*', 'loginKey'], length: 24, warning: 'Links with the old ?key= value stop working.' },
        { path: ['domaindefaults', 'loginKey'], length: 24, warning: 'Links with the old ?key= value stop working.' },
        { path: ['domains', '*', 'agentKey'], length: 24, warning: 'Agents installed with the old key can no longer connect until they are updated by hand.' },
        { path: ['domaindefaults', 'agentKey'], length: 24, warning: 'Agents installed with the old key can no longer connect until they are updated by hand.' },
        { path: ['domains', '*', 'newAccountsPass'], length: 16, warning: null },
        { path: ['domaindefaults', 'newAccountsPass'], length: 16, warning: null }
    ];

    function generatorFor(path) {
        for (var i = 0; i < GENERATORS.length; i++) {
            var g = GENERATORS[i].path;
            if (g.length != path.length) continue;
            var match = true;
            for (var j = 0; j < g.length && match; j++) { if (g[j] != '*' && g[j].toLowerCase() != String(path[j]).toLowerCase()) match = false; }
            if (match) return GENERATORS[i];
        }
        return null;
    }

    // Random letters and digits from the browser's secure random generator, safe to put in a URL or JSON
    function randomSecret(length) {
        var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789', out = '';
        var buf = new Uint8Array(1);
        while (out.length < length) {
            window.crypto.getRandomValues(buf);
            if (buf[0] < 248) { out += chars[buf[0] % 62]; } // 248 = 4 * 62, skip the rest so every character is equally likely
        }
        return out;
    }

    function firstSentence(t) {
        var m = /^(.{0,140}?[.!?])(\s|$)/.exec(t);
        return m ? m[1] : (t.length > 140 ? (t.substring(0, 137) + '...') : t);
    }

    function plainField(s, path, name, types, ctx, warning) {
        var value = getAt(config, path);
        var isSet = (value !== undefined);
        var wrap = el('div', { cls: 'mce-field' + (isSet ? ' mce-isset' : '') });
        var label = el('div', { cls: 'mce-label' }, [el('code', { text: name })]);
        if (ctx.filter) { label.appendChild(el('span', { cls: 'mce-path', text: ' ' + pathText(path.slice(0, -1)) })); }
        wrap.appendChild(label);

        var control;
        var choices = types.filter(function (t) { return t != 'null'; });
        if (choices.length == 0) { choices = ['json']; }
        if (warning || choices[0] == 'json') {
            control = jsonControl(path, s, name);
        } else if (choices.length == 1) {
            if (isSet && !typeMatches(choices[0], value) && !(choices[0] == 'string' && Array.isArray(s.enum))) {
                warning = 'The value in config.json is ' + valueType(value) + ', the schema expects ' + choices[0] + '.';
                control = jsonControl(path, s, name);
            } else {
                control = controlFor(kindFor(s, choices[0]), withInherited(s, path), path, name);
            }
        } else {
            control = multiTypeControl(withInherited(s, path), path, name, choices);
        }
        var inh = inheritedFrom(path);
        if (isSet) { label.appendChild(resetButton(path, false)); }
        else if (inh) { label.appendChild(el('span', { cls: 'mce-inherit', title: 'This domain does not set it, so the value from All domains (defaults) is used', text: 'inherits ' + preview(inh.value) + ' from All domains' })); }
        else if (s['default'] !== undefined && s['default'] !== null && s['default'] !== '') { label.appendChild(el('span', { cls: 'mce-default', text: 'default: ' + preview(s['default']) })); }
        if (isSet && path[0] === 'domains' && path.length == 3 && hasAt(config, ['domaindefaults', name]) && !same(getAt(config, ['domaindefaults', name]), value)) {
            label.appendChild(el('span', { cls: 'mce-default', text: 'overrides ' + preview(getAt(config, ['domaindefaults', name])) + ' from All domains' }));
        }
        wrap.appendChild(control);
        if (warning) { wrap.appendChild(el('div', { cls: 'mce-warn', text: warning })); }
        if (s.description) { wrap.appendChild(el('div', { cls: 'mce-desc', text: s.description })); }
        var over = (path.length == 2) ? overriddenBy(path) : []; // Nested values: the note is on the group
        if (over.length > 0) { wrap.appendChild(el('div', { cls: 'mce-warn', text: 'Not used by ' + over.map(domainTitle).join(', ') + ': ' + ((over.length == 1) ? 'that domain sets' : 'those domains set') + ' its own value. Set it to Inherit on the domain to use the value here.' })); }
        var parent = getAt(config, path.slice(0, -1));
        if (!isSet && isObj(parent) && findKey(parent, '_' + name) != null) { wrap.appendChild(commentedNotice(parent, name, renderMain)); }
        var err = invalid[pathId(path)];
        if (err) { wrap.appendChild(el('div', { cls: 'mce-error', text: err })); wrap.classList.add('mce-invalid'); }
        return wrap;
    }

    function resetButton(path, isGroupReset) {
        return el('button', {
            type: 'button', cls: 'mce-reset', title: 'Remove from config.json, the default is used', text: 'unset',
            onclick: function (e) {
                e.preventDefault(); e.stopPropagation();
                if (isGroupReset && !confirm('Remove "' + path[path.length - 1] + '" and everything in it from config.json?')) return;
                delete invalid[pathId(path)];
                deleteAt(config, path); changed(); renderMain();
            }
        });
    }

    // Called after every edit
    function changed() { updateFooter(); }

    function setValue(path, value) {
        delete invalid[pathId(path)];
        if (value === undefined) { deleteAt(config, path); } else { setAt(config, path, value); }
        changed();
    }

    function markInvalid(path, input, message) {
        invalid[pathId(path)] = message;
        input.classList.add('mce-bad');
        input.title = message;
        changed();
    }

    function clearInvalid(path, input) { delete invalid[pathId(path)]; input.classList.remove('mce-bad'); input.title = ''; }

    function controlFor(kind, s, path, name) {
        var value = getAt(config, path);
        var def = s['default'];
        switch (kind) {
            case 'bool': {
                // Three states: not set (the default applies), explicitly on, explicitly off
                var state = (value === true) ? 'on' : ((value === false) ? 'off' : 'unset');
                var tri = el('div', { cls: 'mce-tri', role: 'radiogroup', 'aria-label': name });
                var unsetText = (s['x-inherited'] ? 'Inherit (' : 'Default (') + ((def === true) ? 'on' : 'off') + ')';
                var unsetTitle = s['x-inherited'] ? 'Leave this out of the domain so the value from All domains (defaults) is used' : 'Leave this out of config.json so the default applies';
                [['unset', unsetText, undefined], ['on', 'On', true], ['off', 'Off', false]].forEach(function (o) {
                    var b = el('button', { type: 'button', cls: 'mce-tribtn' + ((state == o[0]) ? ' mce-on' : ''), role: 'radio', 'aria-checked': String(state == o[0]), text: o[1], title: (o[0] == 'unset') ? unsetTitle : ('Set to ' + o[2] + ' in config.json') });
                    b.addEventListener('click', function () { if (state == o[0]) return; setValue(path, o[2]); refreshField(b); });
                    tri.appendChild(b);
                });
                return tri;
            }
            case 'enum': {
                var sel = el('select', { cls: 'mce-input', 'aria-label': name });
                sel.appendChild(el('option', { value: '', text: '— ' + (s['x-inherited'] ? ('inherit ' + JSON.stringify(def) + ' from All domains') : ('not set' + ((def != null && def !== '') ? (', default ' + JSON.stringify(def)) : ''))) + ' —' }));
                s.enum.forEach(function (v, i) { sel.appendChild(el('option', { value: String(i), text: (v === '') ? '(empty)' : String(v), selected: same(v, value) })); });
                if (value !== undefined && !s.enum.some(function (v) { return same(v, value); })) {
                    sel.appendChild(el('option', { value: 'keep', text: String(value) + ' (not in the list)', selected: true }));
                }
                sel.addEventListener('change', function () {
                    if (sel.value == 'keep') return;
                    setValue(path, (sel.value === '') ? undefined : s.enum[parseInt(sel.value)]);
                    refreshField(sel);
                });
                return sel;
            }
            case 'text': {
                var secret = /pass|secret|key$|token|auth$|apikey/i.test(name) && !/^(cert|.*file|.*path)$/i.test(name);
                var inp = el('input', { cls: 'mce-input', type: secret ? 'password' : 'text', value: (value === undefined) ? '' : value, placeholder: (def != null && def !== '') ? String(def) : 'not set', 'aria-label': name, autocomplete: 'off', spellcheck: 'false' });
                inp.addEventListener('input', function () { setValue(path, (inp.value === '') ? undefined : inp.value); markSet(inp, inp.value !== ''); });
                var gen = generatorFor(path);
                if (!secret && !gen) return inp;
                var row = el('div', { cls: 'mce-row' }, [inp]);
                if (secret) {
                    var show = el('button', { type: 'button', cls: 'mce-btn mce-small', text: 'Show', onclick: function () { inp.type = (inp.type == 'password') ? 'text' : 'password'; show.textContent = (inp.type == 'password') ? 'Show' : 'Hide'; } });
                    row.appendChild(show);
                }
                if (gen) {
                    row.appendChild(el('button', {
                        type: 'button', cls: 'mce-btn mce-small', text: 'Generate', title: 'Fill in a new random value made in this browser',
                        onclick: function () {
                            if (inp.value !== '' && !confirm('Replace the current value with a new random one?' + (gen.warning ? ('\n\n' + gen.warning) : ''))) return;
                            inp.value = randomSecret(gen.length);
                            inp.type = 'text';
                            if (show) { show.textContent = 'Hide'; }
                            setValue(path, inp.value); markSet(inp, true);
                        }
                    }));
                }
                return row;
            }
            case 'number': {
                var isInt = typesOf(s).indexOf('integer') >= 0 && typesOf(s).indexOf('number') < 0;
                var num = el('input', { cls: 'mce-input mce-num', type: 'number', value: (value === undefined) ? '' : value, placeholder: (def != null && def !== '') ? String(def) : 'not set', min: s.minimum, max: s.maximum, step: isInt ? '1' : 'any', 'aria-label': name });
                num.addEventListener('input', function () {
                    if (num.value === '') { clearInvalid(path, num); setValue(path, undefined); markSet(num, false); return; }
                    var n = Number(num.value);
                    if (isNaN(n)) { markInvalid(path, num, 'Not a number.'); return; }
                    if (isInt && Math.floor(n) !== n) { markInvalid(path, num, 'Must be a whole number.'); return; }
                    if (s.minimum != null && n < s.minimum) { markInvalid(path, num, 'Must be at least ' + s.minimum + '.'); return; }
                    if (s.maximum != null && n > s.maximum) { markInvalid(path, num, 'Must be at most ' + s.maximum + '.'); return; }
                    clearInvalid(path, num);
                    setValue(path, n); markSet(num, true);
                });
                return num;
            }
            case 'list': {
                var itemTypes = typesOf(resolve(s.items || {}));
                var numeric = itemTypes.length == 1 && (itemTypes[0] == 'integer' || itemTypes[0] == 'number');
                var ta = el('textarea', { cls: 'mce-input mce-list', rows: Math.min(8, Math.max(2, (Array.isArray(value) ? value.length : 0) + 1)), placeholder: 'One per line' + ((def != null) ? (', default ' + preview(def)) : ''), 'aria-label': name, spellcheck: 'false' });
                ta.value = Array.isArray(value) ? value.join('\n') : '';
                ta.addEventListener('input', function () {
                    var lines = ta.value.split('\n').map(function (l) { return l.trim(); }).filter(function (l) { return l.length > 0; });
                    if (lines.length == 0) { clearInvalid(path, ta); setValue(path, undefined); markSet(ta, false); return; }
                    if (numeric) {
                        var nums = lines.map(Number);
                        if (nums.some(isNaN)) { markInvalid(path, ta, 'Every line must be a number.'); return; }
                        lines = nums;
                    }
                    clearInvalid(path, ta);
                    setValue(path, lines); markSet(ta, true);
                });
                return ta;
            }
            case 'multi': {
                var opts = resolve(s.items).enum;
                var box = el('div', { cls: 'mce-multi' });
                var current = Array.isArray(value) ? value : null;
                opts.forEach(function (o) {
                    var c = el('input', { type: 'checkbox', checked: current ? (current.indexOf(o) >= 0) : (Array.isArray(def) && def.indexOf(o) >= 0) });
                    c.addEventListener('change', function () {
                        var list = [];
                        var all = box.querySelectorAll('input');
                        for (var i = 0; i < all.length; i++) { if (all[i].checked) list.push(opts[i]); }
                        setValue(path, list); markSet(box, true);
                    });
                    box.appendChild(el('label', { cls: 'mce-check' }, [c, ' ', String(o)]));
                });
                return box;
            }
            case 'object': {
                // Only reached for multi type values (like boolean or object), the parent shows a group
                var inner = el('div', { cls: 'mce-groupbody mce-nested' });
                renderObject(inner, s, path, { filter: '', onlySet: false, count: 0 }, 1);
                return inner;
            }
            case 'variant': return variantControl(s, path, name);
            default: return jsonControl(path, s, name);
        }
    }

    // Values that can be more than one type, like "true or an object with options", get a type picker
    function multiTypeControl(s, path, name, choices) {
        var value = getAt(config, path);
        var wrap = el('div', { cls: 'mce-multitype' });
        var sel = el('select', { cls: 'mce-input mce-typepick', 'aria-label': name + ' type' });
        var options = [{ id: '', text: '— ' + (s['x-inherited'] ? ('inherit ' + preview(s['default']) + ' from All domains') : ('not set' + ((s['default'] != null) ? (', default ' + preview(s['default'])) : ''))) + ' —' }];
        choices.forEach(function (t) {
            if (t == 'boolean') { options.push({ id: 'true', text: 'true' }); options.push({ id: 'false', text: 'false' }); }
            else if (t == 'object') { options.push({ id: 'object', text: s.properties ? 'Custom options' : 'Object (JSON)' }); }
            else if (t == 'array') { options.push({ id: 'array', text: 'List' }); }
            else if (t == 'string') { options.push({ id: 'string', text: 'Text' }); }
            else if (t == 'integer' || t == 'number') { options.push({ id: t, text: 'Number' }); }
        });
        var current = '';
        if (value === true) current = 'true';
        else if (value === false) current = 'false';
        else if (value !== undefined) {
            var vt = valueType(value);
            if (vt == 'integer' && choices.indexOf('integer') < 0) vt = 'number';
            current = (choices.indexOf(vt) >= 0) ? vt : 'json';
        }
        options.forEach(function (o) { sel.appendChild(el('option', { value: o.id, text: o.text, selected: o.id == current })); });
        if (current == 'json') { sel.appendChild(el('option', { value: 'json', text: 'Other (JSON)', selected: true })); }
        var body = el('div');
        var draw = function () {
            body.innerHTML = '';
            var v = getAt(config, path);
            var id = sel.value;
            if (id == '' || id == 'true' || id == 'false') return;
            if (id == 'json') { body.appendChild(jsonControl(path, s, name)); return; }
            body.appendChild(controlFor(kindFor(s, id), s, path, name));
        };
        sel.addEventListener('change', function () {
            var id = sel.value;
            var v = getAt(config, path);
            delete invalid[pathId(path)];
            if (id == '') setValue(path, undefined);
            else if (id == 'true') setValue(path, true);
            else if (id == 'false') setValue(path, false);
            else if (id == 'object') { if (!isObj(v)) setValue(path, {}); }
            else if (id == 'array') { if (!Array.isArray(v)) setValue(path, (typeof v == 'string' && v) ? [v] : []); }
            else if (id == 'string') { if (typeof v != 'string') setValue(path, Array.isArray(v) ? v.join(',') : ''); }
            else if (id == 'integer' || id == 'number') { if (typeof v != 'number') setValue(path, (typeof s['default'] == 'number') ? s['default'] : 0); }
            refreshField(sel);
        });
        wrap.appendChild(sel);
        wrap.appendChild(body);
        draw();
        return wrap;
    }

    // Objects that come in several shapes, like the "sms" section where each provider has its own settings
    function variantControl(s, path, name) {
        var v = variantsOf(s);
        var value = getAt(config, path);
        var wrap = el('div');
        var sel = el('select', { cls: 'mce-input', 'aria-label': name });
        sel.appendChild(el('option', { value: '', text: '— not set —' }));
        var current = -1;
        v.values.forEach(function (val, i) {
            if (isObj(value) && same(getAt(value, [v.tag]), val)) current = i;
            sel.appendChild(el('option', { value: String(i), text: v.tag + ': ' + val, selected: false }));
        });
        sel.value = (current >= 0) ? String(current) : '';
        if (value !== undefined && current < 0) { return jsonControl(path, s, name); }
        sel.addEventListener('change', function () {
            if (sel.value === '') { setValue(path, undefined); refreshField(sel); return; }
            var i = parseInt(sel.value);
            var o = {}; o[v.tag] = v.values[i];
            setValue(path, o);
            refreshField(sel);
        });
        wrap.appendChild(sel);
        if (current >= 0) {
            var body = el('div', { cls: 'mce-groupbody mce-nested' });
            renderObject(body, v.schemas[current], path, { filter: '', onlySet: false, count: 0 }, 1);
            wrap.appendChild(body);
        }
        return wrap;
    }

    // Anything the form can't show as a simple control is edited as JSON
    function jsonControl(path, s, name) {
        var value = getAt(config, path);
        var ta = el('textarea', { cls: 'mce-input mce-json', spellcheck: 'false', 'aria-label': name, placeholder: 'JSON value, empty for not set' + ((s && s['default'] != null) ? ('. Default ' + preview(s['default'])) : '') });
        ta.value = (value === undefined) ? '' : JSON.stringify(value, null, 2);
        ta.rows = Math.min(14, Math.max(2, ta.value.split('\n').length));
        ta.addEventListener('input', function () {
            if (ta.value.trim() === '') { clearInvalid(path, ta); setValue(path, undefined); return; }
            var parsed;
            try { parsed = JSON.parse(ta.value); } catch (ex) { markInvalid(path, ta, 'Not valid JSON: ' + ex.message); return; }
            clearInvalid(path, ta);
            setValue(path, parsed);
        });
        return ta;
    }

    function markSet(input, isSet) {
        var f = input.closest('.mce-field');
        if (f) f.classList.toggle('mce-isset', isSet);
    }

    // Redraw one field after a change that alters its shape (type picker, enum reset, check box text)
    function refreshField(input) {
        var f = input.closest('.mce-field');
        var scrollTop = Q('mce-main').scrollTop;
        renderMain();
        Q('mce-main').scrollTop = scrollTop;
    }

    //
    // Raw JSON and review
    //

    function renderRaw(text, error) {
        var main = Q('mce-main'); main.innerHTML = '';
        if (config != null) { renderNav(); }
        main.appendChild(el('div', { cls: 'mce-sectiontitle', text: 'Edit as JSON' }));
        main.appendChild(el('p', { cls: 'mce-muted', text: 'The whole file. Changes here show up in the form when you pick another section.' }));
        var err = el('div', { id: 'mce-rawerror', cls: 'mce-error', text: error || '' });
        var ta = el('textarea', { id: 'mce-raw', cls: 'mce-input mce-raw', spellcheck: 'false', 'aria-label': 'config.json' });
        ta.value = text;
        main.appendChild(err);
        main.appendChild(ta);
        if (config != null) {
            // Apply the JSON as it is typed so Save and the change count follow it. While it does not parse, saving is blocked.
            ta.addEventListener('input', function () {
                try {
                    var p = JSON.parse(ta.value);
                    if (!isObj(p)) throw new Error('config.json must be a JSON object.');
                    config = p; invalid = {};
                    err.textContent = '';
                    ta.classList.remove('mce-bad');
                } catch (ex) {
                    invalid = {}; invalid[RAW_ID] = 'Not valid JSON: ' + ex.message;
                    err.textContent = invalid[RAW_ID];
                    ta.classList.add('mce-bad');
                }
                updateFooter();
            });
        }
        if (config == null) {
            // The file did not parse, the form can't be shown until it does
            setFooter([button('Use this JSON', function () {
                try { var p = JSON.parse(ta.value); if (!isObj(p)) throw new Error('config.json must be a JSON object.'); original = {}; config = p; section = { kind: 'section', key: 'settings' }; render(); }
                catch (ex) { err.textContent = ex.message; }
            }, 'mce-primary')]);
        }
    }

    var RAW_ID = 'Edit as JSON'; // Key in "invalid" while the JSON page holds text that does not parse

    function leaveRaw() {
        var ta = Q('mce-raw');
        if (!ta) return true;
        try {
            var p = JSON.parse(ta.value);
            if (!isObj(p)) throw new Error('config.json must be a JSON object.');
            config = p; invalid = {};
            return true;
        } catch (ex) {
            Q('mce-rawerror').textContent = 'Fix the JSON before leaving this page: ' + ex.message;
            return false;
        }
    }

    // List of changes between two values: { path, kind: added|removed|changed, before, after }
    function diff(a, b, path) {
        var out = [];
        if (same(a, b)) return out;
        if (isObj(a) && isObj(b)) {
            var keys = {};
            Object.keys(a).forEach(function (k) { keys[k] = 1; });
            Object.keys(b).forEach(function (k) { keys[k] = 1; });
            for (var k in keys) {
                var ina = Object.prototype.hasOwnProperty.call(a, k), inb = Object.prototype.hasOwnProperty.call(b, k);
                if (ina && !inb) out.push({ path: path.concat([k]), kind: 'removed', before: a[k] });
                else if (!ina && inb) out.push({ path: path.concat([k]), kind: 'added', after: b[k] });
                else out = out.concat(diff(a[k], b[k], path.concat([k])));
            }
            return out;
        }
        if (a === undefined) return [{ path: path, kind: 'added', after: b }];
        if (b === undefined) return [{ path: path, kind: 'removed', before: a }];
        return [{ path: path, kind: 'changed', before: a, after: b }];
    }

    //
    // Download, load from a file, templates
    //

    function downloadConfig() {
        if (section == 'raw' && !leaveRaw()) return;
        var a = el('a', { href: URL.createObjectURL(new Blob([serialize(config)], { type: 'application/json' })), download: fileName });
        document.body.appendChild(a); a.click(); a.remove();
        setTimeout(function () { URL.revokeObjectURL(a.href); }, 10000);
    }

    function loadFromFile() {
        if (section == 'raw' && !leaveRaw()) return;
        var input = el('input', { type: 'file', accept: '.json,application/json', style: 'display:none' });
        input.addEventListener('change', function () {
            var file = input.files[0];
            input.remove();
            if (!file) return;
            if (file.size > 4 * 1024 * 1024) { alert('That file is too large to be a config.json.'); return; }
            var reader = new FileReader();
            reader.onload = function () {
                var parsed;
                try { parsed = JSON.parse(String(reader.result).replace(/^\uFEFF/, '')); } catch (ex) { alert(file.name + ' is not valid JSON: ' + ex.message); return; }
                if (!isObj(parsed)) { alert(file.name + ' is not a config.json, it must be a JSON object.'); return; }
                if (!confirm('Replace everything in the editor with ' + file.name + '? The file on the server only changes when you press Save, and the review page shows the differences first.')) return;
                config = parsed; invalid = {};
                section = 'review';
                render();
                showNotice([el('span', { text: 'Loaded ' + file.name + '. The list below compares it with ' + fileName + ' on the server.' })]);
            };
            reader.readAsText(file);
        });
        document.body.appendChild(input);
        input.click();
    }

    // Starting points for common setups. Applying one only fills in values that are not set yet, nothing is overwritten.
    var TEMPLATES = [
        {
            title: "Public server with Let's Encrypt",
            description: "A server reached from the internet on ports 443 and 80, with a free certificate from Let's Encrypt. Replace mesh.example.com and the email address, and set production to true once a test run works.",
            values: [[['settings', 'cert'], 'mesh.example.com'], [['settings', 'port'], 443], [['settings', 'redirPort'], 80],
                [['letsEncrypt', 'email'], 'admin@example.com'], [['letsEncrypt', 'names'], 'mesh.example.com'], [['letsEncrypt', 'production'], false]]
        },
        {
            title: 'Behind a reverse proxy',
            description: 'MeshCentral listens on 4430 without TLS and a proxy on the same machine (nginx, Caddy, Traefik...) handles HTTPS on 443. Set cert to the public name and trustedProxy to the address of the proxy.',
            values: [[['settings', 'cert'], 'mesh.example.com'], [['settings', 'port'], 4430], [['settings', 'aliasPort'], 443], [['settings', 'redirPort'], 800], [['settings', 'redirAliasPort'], 80],
                [['settings', 'tlsOffload'], '127.0.0.1'], [['settings', 'trustedProxy'], '127.0.0.1'], [['settings', 'agentPong'], 300]]
        },
        {
            title: 'MongoDB database',
            description: 'Store data in MongoDB instead of the built-in database. Existing data is not moved, see the MeshCentral guide for --dbexport and --dbimport.',
            values: [[['settings', 'mongoDb'], 'mongodb://127.0.0.1:27017/meshcentral'], [['settings', 'mongoDbName'], 'meshcentral']]
        },
        {
            title: 'Email with SMTP',
            description: 'Lets the server send account verification, password reset and notification emails. Fill in your mail server, the account and its password (SMTP email section).',
            values: [[['smtp', 'host'], 'smtp.example.com'], [['smtp', 'port'], 587], [['smtp', 'from'], 'meshcentral@example.com'], [['smtp', 'user'], 'meshcentral@example.com'], [['smtp', 'tls'], false]]
        },
        {
            title: 'Daily backups',
            description: 'A backup every 24 hours, kept for 10 days, in a ZIP file protected by a new random password. Keep that password somewhere safe, the backups cannot be opened without it.',
            values: [[['settings', 'autoBackup', 'backupIntervalHours'], 24], [['settings', 'autoBackup', 'keepLastDaysBackup'], 10], [['settings', 'autoBackup', 'zipPassword'], function () { return randomSecret(32); }]]
        },
        {
            title: 'Stricter sign-in for the default domain',
            description: 'Only administrators can create accounts, and passwords must be at least 12 characters, not a common password and not one of the last 5 used.',
            values: [[['domains', '', 'newAccounts'], false], [['domains', '', 'passwordRequirements', 'min'], 12],
                [['domains', '', 'passwordRequirements', 'banCommonPasswords'], true], [['domains', '', 'passwordRequirements', 'oldPasswordBan'], 5]]
        }
    ];

    function renderTemplates(main) {
        main.appendChild(el('div', { cls: 'mce-sectiontitle', text: 'Templates' }));
        main.appendChild(el('p', { cls: 'mce-muted', text: 'Starting points for common setups. A template only fills in values that are not set yet and never overwrites one. Check the result on the review page, the example names have to be replaced before saving.' }));
        TEMPLATES.forEach(function (tpl) {
            var list = el('ul', { cls: 'mce-tpllist' }, tpl.values.map(function (v) {
                return el('li', null, [el('code', { text: pathText(v[0]) }), ': ', (typeof v[1] == 'function') ? 'a new random value' : JSON.stringify(v[1])]);
            }));
            main.appendChild(el('div', { cls: 'mce-tpl' }, [
                el('div', { cls: 'mce-tplhead' }, [el('strong', { text: tpl.title }), button('Apply', function () { applyTemplate(tpl); }, 'mce-small mce-primary')]),
                el('p', { cls: 'mce-muted', text: tpl.description }),
                list
            ]));
        });
    }

    function applyTemplate(tpl) {
        var added = [], kept = [];
        tpl.values.forEach(function (v) {
            if (hasAt(config, v[0])) { kept.push(pathText(v[0])); return; }
            setAt(config, v[0], (typeof v[1] == 'function') ? v[1]() : v[1]);
            added.push(pathText(v[0]));
        });
        section = 'review';
        render();
        var msg = [el('strong', { text: tpl.title + ': ' }), el('span', { text: added.length + ' value(s) added' + (added.length ? '' : ', everything was already set') + '.' })];
        if (kept.length) { msg.push(el('span', { text: ' Already set, left as they were: ' + kept.join(', ') + '.' })); }
        showNotice(msg);
    }

    function isSecretName(name) { return /pass|secret|token|apikey|key$/i.test(String(name)) && !/(file|path|size)$/i.test(String(name)); }

    // Copy of a value with the secrets inside it hidden, for showing whole objects on the review page
    function maskSecrets(v) {
        if (Array.isArray(v)) return v.map(maskSecrets);
        if (!isObj(v)) return v;
        var out = {};
        for (var k in v) { out[k] = (isSecretName(k) && (v[k] != null) && (typeof v[k] != 'object') && (typeof v[k] != 'boolean')) ? '••••' : maskSecrets(v[k]); }
        return out;
    }

    function renderReview(main) {
        main.appendChild(el('div', { cls: 'mce-sectiontitle', text: 'Review changes' }));
        var bad = Object.keys(invalid);
        if (bad.length > 0) {
            main.appendChild(el('p', { cls: 'mce-error', text: 'These values need fixing before saving:' }));
            main.appendChild(el('ul', null, bad.map(function (id) { return el('li', { text: pathText(id.split('\u0001')) + ': ' + invalid[id] }); })));
        }
        var changes = diff(original, config, []);
        if (changes.length == 0) { main.appendChild(el('p', { cls: 'mce-muted', text: 'No changes.' })); return; }
        var table = el('table', { cls: 'mce-diff' }, [el('tr', null, [el('th', { text: 'Setting' }), el('th', { text: 'Before' }), el('th', { text: 'After' })])]);
        changes.forEach(function (c) {
            var secret = isSecretName(c.path[c.path.length - 1]);
            var show = function (v) { return (v === undefined) ? '(not set)' : (secret ? '•••• (hidden)' : preview(maskSecrets(v))); };
            table.appendChild(el('tr', { cls: 'mce-' + c.kind }, [el('td', null, [el('code', { text: pathText(c.path) })]), el('td', { text: show(c.before) }), el('td', { text: show(c.after) })]));
        });
        main.appendChild(table);
        var warnings = checkWarnings();
        if (warnings.length > 0) { main.appendChild(el('div', { cls: 'mce-warn' }, warnings.map(function (w) { return el('p', { text: w }); }))); }
    }

    var CSS = [
        '.mce-root{--mce-bg:#fff;--mce-fg:#222;--mce-muted:#666;--mce-line:#d6d9dc;--mce-soft:#f3f5f7;--mce-accent:#1e63b7;--mce-accentfg:#fff;--mce-set:#e8f1fc;--mce-err:#b3261e;--mce-warnbg:#fff6dd;--mce-warnfg:#6b4e00;',
        'position:fixed;inset:0;z-index:20000;background:rgba(0,0,0,.45);display:none;align-items:center;justify-content:center;font-family:Arial,Helvetica,sans-serif;font-size:14px;color:var(--mce-fg)}',
        '.mce-root.mce-dark{--mce-bg:#1e1f22;--mce-fg:#e6e6e6;--mce-muted:#a0a4a8;--mce-line:#3a3d42;--mce-soft:#2a2c30;--mce-accent:#4c8fe0;--mce-accentfg:#fff;--mce-set:#24344a;--mce-err:#ff8a80;--mce-warnbg:#3b3420;--mce-warnfg:#f3d98b}',
        '.mce-panel{background:var(--mce-bg);width:min(1200px,96vw);height:92vh;display:flex;flex-direction:column;border-radius:8px;box-shadow:0 10px 40px rgba(0,0,0,.4);overflow:hidden}',
        '.mce-header{display:flex;gap:12px;align-items:center;padding:10px 14px;border-bottom:1px solid var(--mce-line);flex-wrap:wrap}',
        '.mce-title{font-weight:bold;font-size:16px;flex:1 1 auto;min-width:200px}',
        '.mce-search{flex:0 1 320px;min-width:160px;padding:6px 8px;border:1px solid var(--mce-line);border-radius:4px;background:var(--mce-bg);color:var(--mce-fg)}',
        '.mce-onlyset{white-space:nowrap;cursor:pointer}',
        '.mce-close{background:none;border:none;font-size:18px;cursor:pointer;color:var(--mce-fg);padding:2px 6px}',
        '.mce-notice{padding:8px 14px;background:var(--mce-warnbg);color:var(--mce-warnfg);border-bottom:1px solid var(--mce-line);position:relative}',
        '.mce-notice .mce-close{position:absolute;right:8px;top:4px;color:inherit}',
        '.mce-content{flex:1 1 auto;display:flex;min-height:0}',
        '.mce-nav{flex:0 0 210px;overflow-y:auto;border-right:1px solid var(--mce-line);background:var(--mce-soft);padding:6px 0}',
        '.mce-navhead{font-size:11px;text-transform:uppercase;letter-spacing:.05em;color:var(--mce-muted);padding:10px 12px 4px}',
        '.mce-navitem{padding:6px 12px;cursor:pointer;display:flex;justify-content:space-between;gap:6px;word-break:break-all}',
        '.mce-navitem:hover,.mce-navitem:focus{background:var(--mce-set);outline:none}',
        '.mce-navitem.mce-active{background:var(--mce-accent);color:var(--mce-accentfg)}',
        '.mce-navadd{color:var(--mce-accent)}',
        '.mce-count{font-size:11px;background:var(--mce-accent);color:var(--mce-accentfg);border-radius:8px;padding:0 6px;min-width:0}',
        '.mce-count:empty{display:none}',
        '.mce-navitem.mce-active .mce-count{background:var(--mce-accentfg);color:var(--mce-accent)}',
        '.mce-main{flex:1 1 auto;overflow-y:auto;padding:12px 18px 40px}',
        '.mce-sectiontitle{font-size:18px;font-weight:bold;margin:4px 0 6px;display:flex;justify-content:space-between;align-items:center}',
        '.mce-resulthead{font-weight:bold;margin:18px 0 4px;padding-bottom:4px;border-bottom:1px solid var(--mce-line)}',
        '.mce-muted{color:var(--mce-muted);margin:4px 0 10px}',
        '.mce-field{padding:8px 10px;border-radius:6px;margin:2px 0;border-left:3px solid transparent}',
        '.mce-field.mce-isset{background:var(--mce-set);border-left-color:var(--mce-accent)}',
        '.mce-field.mce-invalid{border-left-color:var(--mce-err)}',
        '.mce-label{display:flex;align-items:center;gap:8px;margin-bottom:4px;flex-wrap:wrap}',
        '.mce-root code{color:inherit;background:none;font-family:Consolas,Menlo,monospace}',
        '.mce-label code,.mce-group summary code{font-weight:bold;font-size:13px}',
        '.mce-path{color:var(--mce-muted);font-size:12px}',
        '.mce-default{color:var(--mce-muted);font-size:12px}',
        '.mce-inherit{font-size:12px;color:var(--mce-accent);font-weight:normal}',
        '.mce-intro{background:var(--mce-soft);border:1px solid var(--mce-line);border-radius:6px;padding:4px 12px;margin:6px 0 12px}',
        '.mce-intro p{margin:6px 0}',
        '.mce-navdomain{padding-left:22px}',
        '.mce-btn.mce-restart{background:var(--mce-warnbg);color:var(--mce-warnfg);border-color:var(--mce-warnfg)}',
        '.mce-desc{color:var(--mce-muted);font-size:12px;margin-top:4px;line-height:1.4}',
        '.mce-input{box-sizing:border-box;padding:5px 7px;border:1px solid var(--mce-line);border-radius:4px;background:var(--mce-bg);color:var(--mce-fg);font-size:13px;max-width:100%}',
        'input.mce-input,select.mce-input{width:420px}',
        '.mce-num{width:180px !important}',
        'textarea.mce-input{width:100%;font-family:Consolas,Menlo,monospace}',
        '.mce-raw{height:calc(92vh - 220px);min-height:300px}',
        '.mce-bad{border-color:var(--mce-err) !important;outline:1px solid var(--mce-err)}',
        '.mce-row{display:flex;gap:6px;align-items:center}',
        '.mce-check{cursor:pointer;display:inline-flex;align-items:center;gap:4px;margin-right:14px}',
        '.mce-tri{display:inline-flex;border:1px solid var(--mce-line);border-radius:4px;overflow:hidden}',
        '.mce-tribtn{border:none;border-left:1px solid var(--mce-line);background:var(--mce-bg);color:var(--mce-fg);padding:4px 12px;cursor:pointer;font-size:13px}',
        '.mce-tribtn:first-child{border-left:none}',
        '.mce-tribtn.mce-on{background:var(--mce-accent);color:var(--mce-accentfg)}',
        '.mce-tribtn:focus-visible{outline:2px solid var(--mce-accent);outline-offset:-2px}',
        '.mce-multi{display:flex;flex-wrap:wrap;gap:4px}',
        '.mce-typepick{width:220px !important;margin-bottom:6px}',
        '.mce-group{margin:6px 0;border:1px solid var(--mce-line);border-radius:6px}',
        '.mce-group>summary{padding:8px 10px;cursor:pointer;background:var(--mce-soft);border-radius:6px}',
        '.mce-group[open]>summary{border-bottom:1px solid var(--mce-line);border-radius:6px 6px 0 0}',
        '.mce-group>.mce-muted{padding:0 12px}',
        '.mce-summarydesc{color:var(--mce-muted);font-size:12px}',
        '.mce-groupbody{padding:4px 8px}',
        '.mce-nested{border-left:2px solid var(--mce-line);margin-top:6px}',
        '.mce-badge{font-size:11px;background:var(--mce-accent);color:var(--mce-accentfg);border-radius:8px;padding:0 6px;margin-left:6px}',
        '.mce-reset{font-size:11px;background:none;border:1px solid var(--mce-line);border-radius:4px;color:var(--mce-muted);cursor:pointer;padding:1px 6px;margin-left:6px}',
        '.mce-reset:hover{color:var(--mce-err);border-color:var(--mce-err)}',
        '.mce-unknown>summary{color:var(--mce-warnfg);background:var(--mce-warnbg)}',
        '.mce-commented{margin-top:6px;font-size:12px;color:var(--mce-muted);display:flex;gap:6px;align-items:center;flex-wrap:wrap}',
        '.mce-commented code{background:var(--mce-soft);padding:1px 4px;border-radius:3px;word-break:break-all}',
        '.mce-warn{background:var(--mce-warnbg);color:var(--mce-warnfg);padding:6px 10px;border-radius:4px;margin-top:6px;font-size:13px}',
        '.mce-warn p{margin:4px 0}',
        '.mce-error{color:var(--mce-err);font-size:13px;margin-top:4px}',
        '.mce-message{padding:40px;text-align:center}',
        '.mce-footer{display:flex;justify-content:space-between;align-items:center;gap:10px;padding:10px 14px;border-top:1px solid var(--mce-line);flex-wrap:wrap}',
        '.mce-status{color:var(--mce-muted)}',
        '.mce-btn{padding:6px 14px;border:1px solid var(--mce-line);border-radius:4px;background:var(--mce-soft);color:var(--mce-fg);cursor:pointer;font-size:13px}',
        '.mce-btn:disabled{opacity:.5;cursor:default}',
        '.mce-btn.mce-primary{background:var(--mce-accent);border-color:var(--mce-accent);color:var(--mce-accentfg)}',
        '.mce-btn.mce-small{padding:1px 8px;font-size:12px}',
        '.mce-tpl{border:1px solid var(--mce-line);border-radius:6px;padding:10px 12px;margin:10px 0}',
        '.mce-tplhead{display:flex;justify-content:space-between;align-items:center;gap:10px}',
        '.mce-tpllist{margin:4px 0 0;padding-left:20px;font-size:12px;color:var(--mce-muted)}',
        '.mce-diff{border-collapse:collapse;width:100%;font-size:13px}',
        '.mce-diff th,.mce-diff td{border-bottom:1px solid var(--mce-line);padding:6px 8px;text-align:left;vertical-align:top;word-break:break-all}',
        '.mce-diff tr.mce-added td:last-child{color:#2e7d32}',
        '.mce-diff tr.mce-removed td:nth-child(2){text-decoration:line-through;color:var(--mce-err)}',
        '@media (max-width:700px){.mce-panel{width:100vw;height:100vh;border-radius:0}.mce-nav{flex-basis:140px}input.mce-input,select.mce-input{width:100%}}'
    ].join('\n');

    return { open: open, close: close, onMessage: onMessage };
})();
