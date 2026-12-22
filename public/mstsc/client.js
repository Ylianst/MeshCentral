/*
 * Copyright (c) 2015 Sylvain Peyrefitte
 *
 * This file is part of mstsc.js.
 *
 * mstsc.js is free software: you can redistribute it and/or modify
 * it under the terms of the GNU General Public License as published by
 * the Free Software Foundation, either version 3 of the License, or
 * (at your option) any later version.
 *
 * This program is distributed in the hope that it will be useful,
 * but WITHOUT ANY WARRANTY; without even the implied warranty of
 * MERCHANTABILITY or FITNESS FOR A PARTICULAR PURPOSE. See the
 * GNU General Public License for more details.
 *
 * You should have received a copy of the GNU General Public License
 * along with this program. If not, see <http://www.gnu.org/licenses/>.
 */
/*
 * added get clipboard from remote RDP - Simon Smith 2024
 * added set clipboard to remote RDP - Simon Smith 2024
 */

(function() {
	/**
	 * Mouse button mapping
	 * @param button {integer} client button number
	 */
	function mouseButtonMap(button) {
		switch(button) {
		    case 0: return 1;
		    case 2: return 2;
		    default: return 0;
		}
	};
	
	/**
	 * Mstsc client
	 * Input client connection (mouse and keyboard)
	 * bitmap processing
	 * @param canvas {canvas} rendering element
	 */
	function Client(canvas) {
		this.canvas = canvas;
		// create renderer
		this.render = new Mstsc.Canvas.create(this.canvas); 
		this.socket = null;
        this.activeSession = false;
        this.mouseNagleTimer = null;
        this.mouseNagleData = null;
		this.install();
	}

    /*
    obj.mNagleTimer = setTimeout(function () {
        obj.send(String.fromCharCode(5, obj.buttonmask) + ShortToStr(obj.mx) + ShortToStr(obj.my));
        obj.mNagleTimer = null;
    }, 50);
    */

	Client.prototype = {
		install : function () {
            var self = this;

            // Bind mouse move event
			this.canvas.addEventListener('mousemove', function (e) {
                if (!self.socket || !self.activeSession) return;
                var rect = e.target.getBoundingClientRect();
                self.mouseNagleData = ['mouse', e.clientX - rect.left, e.clientY - rect.top, 0, false];
                if (self.mouseNagleTimer == null) {
                    //console.log('sending', self.mouseNagleData);
                    self.mouseNagleTimer = setTimeout(function () { self.socket.send(JSON.stringify(self.mouseNagleData)); self.mouseNagleTimer = null; }, 50);
                }
                //self.socket.send(JSON.stringify(this.mouseNagleData));
                e.preventDefault();
				return false;
			});
			this.canvas.addEventListener('mousedown', function (e) {
                if (!self.socket || !self.activeSession) return;
                if (self.mouseNagleTimer != null) { clearTimeout(self.mouseNagleTimer); self.mouseNagleTimer = null; }
                var rect = e.target.getBoundingClientRect();
                self.socket.send(JSON.stringify(['mouse', e.clientX - rect.left, e.clientY - rect.top, mouseButtonMap(e.button), true]));
				e.preventDefault();
				return false;
			});
			this.canvas.addEventListener('mouseup', function (e) {
				if (!self.socket || !self.activeSession) return;
                if (self.mouseNagleTimer != null) { clearTimeout(self.mouseNagleTimer); self.mouseNagleTimer = null; }
                var rect = e.target.getBoundingClientRect();
                self.socket.send(JSON.stringify(['mouse', e.clientX - rect.left, e.clientY - rect.top, mouseButtonMap(e.button), false]));
				e.preventDefault();
				return false;
			});
			this.canvas.addEventListener('contextmenu', function (e) {
				if (!self.socket || !self.activeSession) return;
                if (self.mouseNagleTimer != null) { clearTimeout(self.mouseNagleTimer); self.mouseNagleTimer = null; }
                var rect = e.target.getBoundingClientRect();
                self.socket.send(JSON.stringify(['mouse', e.clientX - rect.left, e.clientY - rect.top, mouseButtonMap(e.button), false]));
				e.preventDefault();
				return false;
			});
			this.canvas.addEventListener('wheel', function (e) {
				if (!self.socket || !self.activeSession) return;
                if (self.mouseNagleTimer != null) { clearTimeout(self.mouseNagleTimer); self.mouseNagleTimer = null; }
                var rect = e.target.getBoundingClientRect();
                return sendWheel(self, e, e.clientX - rect.left, e.clientY - rect.top, false);
			}, { passive: false });
			
			// Bind keyboard event
			window.addEventListener('keydown', function (e) {
				if (!self.socket || !self.activeSession) return;
                self.socket.send(JSON.stringify(['scancode', Mstsc.scancode(e), true]));
				e.preventDefault();
				return false;
			});
			window.addEventListener('keyup', function (e) {
				if (!self.socket || !self.activeSession) return;
                self.socket.send(JSON.stringify(['scancode', Mstsc.scancode(e), false]));
				e.preventDefault();
				return false;
			});
			
			window.addEventListener('blur', function () {
				if (!self.socket || !self.activeSession) return;
				// Release modifiers so they can't get stuck on the remote after an Alt+Tab (issue #330).
				var mods = [42, 54, 29, 57373, 56, 57400, 57435, 57436];
				for (var i = 0; i < mods.length; i++) { self.socket.send(JSON.stringify(['scancode', mods[i], false])); }
			});

			return this;
        },
        /**
		 * disconnect
		 */
        disconnect: function () {
            if (this.socket) { this.socket.close(); }
        },
		/**
		 * connect
		 * @param ip {string} ip target for rdp
		 * @param domain {string} microsoft domain
		 * @param username {string} session username
		 * @param password {string} session password
		 * @param next {function} asynchrone end callback
		 */
		connect : function (ip, domain, username, password, options, next) {
			// Start connection
            var self = this;
            this.socket = new WebSocket(new URL('mstscrelay.ashx', 'wss://' + window.location.host + window.location.pathname).href);
            this.socket.binaryType = 'arraybuffer';
            this.socket.onopen = function () {
                //console.log("WS-OPEN");
                self.socket.send(JSON.stringify(['infos', {
                    ip: ip,
                    port: 3389,
                    screen: {
                        width: self.canvas.width,
                        height: self.canvas.height
                    },
                    domain: domain,
                    username: username,
                    password: password,
                    options: options,
                    locale: Mstsc.locale()
                }]));
                self.prevClipboardText = null;
                self.clipboardReadTimer = setInterval(function(){
                    if(navigator.clipboard.readText != null){
                        if (Mstsc.browser() == 'firefox') return; // this is needed because firefox pops up a PASTE option every second which is annoying
                        navigator.clipboard.readText()
                        .then(function(data){
                            if(data != self.prevClipboard){
                                self.prevClipboard = data;
                                if (self.socket) { self.socket.send(JSON.stringify(['clipboard', data])); }
                            }
                        })
                        .catch(function(){ });
                    }
                }, 1000);
            };
            this.socket.onmessage = function (evt) {
                if (typeof evt.data == 'string') {
                    // This is a JSON text string, parse it.
                    var msg = JSON.parse(evt.data);
                    switch (msg[0]) {
                        case 'rdp-connect': {
                            //console.log('[mstsc.js] connected');
                            self.activeSession = true;
                            break;
                        }
                        case 'rdp-bitmap': {
                            if (self.bitmapData == null) break;
                            var bitmap = msg[1];
                            bitmap.data = self.bitmapData; // Use the binary data that was sent earlier.
                            delete self.bitmapData;
                            //console.log('[mstsc.js] bitmap update bpp : ' + bitmap.bitsPerPixel);
                            self.render.update(bitmap);
                            break;
                        }
                        case 'rdp-close': {
                            //console.log('[mstsc.js] close');
                            self.activeSession = false;
                            next(null);
                            break;
                        }
                        case 'rdp-error': {
                            var err = msg[1];
                            console.log('[mstsc.js] error : ' + err.code + '(' + err.message + ')');
                            self.activeSession = false;
                            next(err);
                            break;
                        }
                        case 'rdp-clipboard': {
                            if ((msg[1] != null) && (navigator.clipboard.writeText != null)) { 
                                navigator.clipboard.writeText(msg[1]) // Put remote clipboard data into our clipboard
                                .then(function() { })
                                .catch(function(err) { console.log('clipboard.writeText Error', err); });
                            }
                            break;
                        }
                    }
                } else {
                    // This is binary bitmap data, store it.
                    self.bitmapData = evt.data;
                }
            };
            this.socket.onclose = function () {
                //console.log("WS-CLOSE");
                self.activeSession = false;
                clearInterval(self.clipboardReadTimer);
                self.prevClipboardText = null;
                next(null);
            };
		}
	}
	
    // A wheel notch is 120 RDP units. Accumulate small trackpad events in
    // hundredths of a line so 100 CSS pixels (or three lines) send one notch.
    function sendWheel(client, e, x, y, reverse) {
        if (e.preventDefault) { e.preventDefault(); }
        var mode = e.deltaMode, delta;
        if (typeof e.deltaY == 'number') {
            // The relay handles vertical scrolling only.
            if (Math.abs(e.deltaX) > Math.abs(e.deltaY)) return false;
            delta = e.deltaY * (mode == 1 ? 100 : mode == 2 ? 300 : 3);
        } else if (e.detail) {
            if (e.axis && e.axis == e.HORIZONTAL_AXIS) return false;
            delta = e.detail * 100;
        } else {
            // Legacy mousewheel and synthetic touch events in the desktop view.
            delta = -(e.wheelDeltaY != null ? e.wheelDeltaY : e.wheelDelta) * 2.5;
        }
        if (!isFinite(delta) || !delta) return false;

        var now = performance.now(), wheel = client.wheel;
        if (!wheel || wheel.socket != client.socket || now - wheel.time > 500 || wheel.remainder * delta < 0) {
            wheel = client.wheel = { socket: client.socket, remainder: 0 };
        }
        wheel.time = now;
        wheel.remainder += Math.max(-300, Math.min(300, delta));
        var lines = Math.trunc(wheel.remainder / 100);
        if (lines) {
            wheel.remainder -= lines * 100;
            var step = lines * (reverse ? 40 : -40);
            client.socket.send(JSON.stringify(['wheel', x, y, step, step < 0, false]));
        }
        return false;
    }

	MstscClient = { create : function (canvas) { return new Client(canvas); }, sendWheel : sendWheel }
})();
