/** 
* @description Remote Desktop
* @author Ylian Saint-Hilaire
* @version v0.0.2g
*/

// Polyfill Uint8Array.slice() for IE
if (!Uint8Array.prototype.slice) { Object.defineProperty(Uint8Array.prototype, 'slice', { value: function (begin, end) { return new Uint8Array(Array.prototype.slice.call(this, begin, end)); } }); }

function isWindowsBrowser() {
    return navigator && !!(/win/i).exec(navigator.platform);
}

// Construct a MeshServer object
var CreateAgentRemoteDesktop = function (canvasid, scrolldiv) {
    var obj = {}
    obj.CanvasId = canvasid;
    if (typeof canvasid === 'string') obj.CanvasId = Q(canvasid);
    obj.Canvas = obj.CanvasId.getContext('2d');
    obj.scrolldiv = scrolldiv;
    obj.State = 0;
    obj.PendingOperations = [];
    obj.tilesReceived = 0;
    obj.TilesDrawn = 0;
    obj.KillDraw = 0;
    obj.ipad = false;
    obj.tabletKeyboardVisible = false;
    obj.LastX = 0;
    obj.LastY = 0;
    obj.touchenabled = 0;
    obj.submenuoffset = 0;
    obj.touchtimer = null;
    obj.TouchArray = {};
    obj.connectmode = 0; // 0 = HTTP, 1 = WebSocket, 2 = WebRTC
    obj.connectioncount = 0;
    obj.rotation = 0;
    obj.protocol = 2; // KVM
    obj.debugmode = 0;
    obj.firstUpKeys = [];
    obj.stopInput = false;
    obj.localKeyMap = true;
    obj.remoteKeyMap = false; // If false, the remote keyboard mapping is not used.
    obj.pressedKeys = [];
    obj._altGrArmed = false;       // Windows AltGr detection
    obj._altGrTimeout = 0;
    obj._altGrDeferredDown = false; // a ControlLeft keydown is held back pending AltGr detection
    obj.isWindowsBrowser = isWindowsBrowser();

    obj.sessionid = 0;
    obj.username;
    obj.oldie = false;
    obj.ImageType = 1; // 1 = JPEG, 2 = PNG, 3 = TIFF, 4 = WebP
    obj.CompressionLevel = 50;
    obj.ScalingLevel = 1024;
    obj.FrameRateTimer = 100;
    obj.SwapMouse = false;
    obj.UseExtendedKeyFlag = true;
    obj.FirstDraw = false;

    // H.264 video (MNG_KVM_VIDEO = 91), from desktop peers that send video instead of tiles. These code paths only run when command 91 is received.
    obj.videoCodecs = []; // Video codecs this viewer can decode, sent to the server as "vcodecs" in the options message. Set by obj.EnableVideo().
    obj.videoEnabled = false; // True once obj.EnableVideo() was called (video desktop peers, H.264 recordings)
    obj.videoDecoder = null; // WebCodecs VideoDecoder
    obj.videoActive = false; // True once a MNG_KVM_VIDEO command was received
    obj.videoWaitKey = true; // Drop delta frames until the next key frame
    obj.videoCodecStr = null; // Codec string the decoder is configured with, from the SPS, for example 'avc1.640032'
    obj.videoCodedWidth = 0;
    obj.videoCodedHeight = 0;
    obj.videoPending = 0; // Chunks given to the decoder that did not produce an output frame yet
    obj.videoIdleWaiters = [];
    obj.videoIdleTimer = null;
    obj.videoLastRefresh = 0;
    obj.videoRefreshTimer = null; // Key frame request deferred by the rate limit
    obj.videoGotOutput = false; // The decoder output a frame since it was (re)configured, the backlog check waits for it (late joiner GOP burst)
    obj.videoBacklogDrop = true; // Live view: drop delta frames when the decoder falls behind. The player sets this to false.
    obj.videoUnsupportedCodec = null;
    obj.videoUnsupportedShown = false;
    obj.recordWaitKey = false;
    obj.onVideoUnsupported = null;

    // Detect H.264 (WebCodecs) support. Only called for video desktop peers and H.264 recordings, other sessions don't advertise or probe video codecs.
    obj.EnableVideo = function () {
        if (obj.videoEnabled) return;
        obj.videoEnabled = true;
        try {
            if ((typeof VideoDecoder == 'function') && (typeof EncodedVideoChunk == 'function') && ((typeof window == 'undefined') || (window.isSecureContext !== false))) {
                obj.videoCodecs = ['h264'];
                if (typeof VideoDecoder.isConfigSupported == 'function') {
                    // Async refinement, resolves before the options message is sent. Clear the list if neither Baseline nor High is supported.
                    var videoConfigCheck = function (c) { try { return VideoDecoder.isConfigSupported({ codec: c }).then(function (r) { return ((r != null) && (r.supported === true)); }, function () { return false; }); } catch (ex) { return Promise.resolve(false); } }
                    Promise.all([videoConfigCheck('avc1.42E01F'), videoConfigCheck('avc1.640032')]).then(function (r) {
                        if ((r[0] == false) && (r[1] == false)) { obj.videoCodecs = []; if (obj.debugmode > 0) { console.log('KVM-Video: H.264 decoding is not supported by this browser'); } }
                    });
                }
            }
        } catch (ex) { obj.videoCodecs = []; }
    }

    // Remote user mouse and keyboard lock
    obj.onRemoteInputLockChanged = null;
    obj.RemoteInputLock = null;

    // Remote keyboard state
    obj.onKeyboardStateChanged = null;
    obj.KeyboardState = 0; // 1 = NumLock, 2 = ScrollLock, 4 = CapsLock

    obj.ScreenWidth = 960;
    obj.ScreenHeight = 701;
    obj.width = 960;
    obj.height = 960;

    obj.displays = null;
    obj.selectedDisplay = null;

    obj.onScreenSizeChange = null;
    obj.onMessage = null;
    obj.onConnectCountChanged = null;
    obj.onDebugMessage = null;
    obj.onTouchEnabledChanged = null;
    obj.onDisplayinfo = null;
    obj.accumulator = null;

    var xMouseCursorActive = true;
    var xMouseCursorCurrent = 'default';
    obj.mouseCursorActive = function (x) { if (xMouseCursorActive == x) return; xMouseCursorActive = x; obj.CanvasId.style.cursor = ((x == true) ? xMouseCursorCurrent : 'default'); }
    var mouseCursors = ['default', 'progress', 'crosshair', 'pointer', 'help', 'text', 'no-drop', 'move', 'nesw-resize', 'ns-resize', 'nwse-resize', 'w-resize', 'alias', 'wait', 'none', 'not-allowed', 'col-resize', 'row-resize', 'copy', 'zoom-in', 'zoom-out'];

    obj.Start = function () {
        obj.State = 0;
        obj.accumulator = null;
    }

    obj.Stop = function () {
        obj.setRotation(0);
        obj.UnGrabKeyInput();
        obj.UnGrabMouseInput();
        obj.touchenabled = 0;
        obj.ResetVideo();
        if (obj.videoRefreshTimer != null) { clearTimeout(obj.videoRefreshTimer); obj.videoRefreshTimer = null; }
        if (obj.onScreenSizeChange != null) { obj.onScreenSizeChange(obj, obj.ScreenWidth, obj.ScreenHeight, obj.CanvasId); }
        obj.Canvas.clearRect(0, 0, obj.CanvasId.width, obj.CanvasId.height);
    }

    obj.xxStateChange = function (newstate) {
        if (obj.State == newstate) return;
        obj.State = newstate;
        obj.CanvasId.style.cursor = 'default';
        //console.log('xxStateChange', newstate);
        switch (newstate) {
            case 0: {
                // Disconnect
                obj.Stop();
                break;
            }
            case 3: {
                // Websocket connected

                break;
            }
        }
    }

    obj.send = function (x) {
        if (obj.debugmode > 2) { console.log('KSend(' + x.length + '): ' + rstr2hex(x)); }
        if (obj.parent != null) { obj.parent.send(x); }
    }

    // KVM Control.
    // Routines for processing incoming packets from the AJAX server, and handling individual messages.
    obj.ProcessPictureMsg = function (data, X, Y) {
        //if (obj.targetnode != null) obj.Debug("ProcessPictureMsg " + X + "," + Y + " - " + obj.targetnode.substring(0, 8));
        var tile = new Image();
        tile.xcount = obj.tilesReceived++;
        var r = obj.tilesReceived, tdata = data.slice(4), ptr = 0, strs = [];
        // String.fromCharCode.apply() can't handle very large argument count, so we have to split like this.
        while ((tdata.byteLength - ptr) > 50000) { strs.push(String.fromCharCode.apply(null, tdata.slice(ptr, ptr + 50000))); ptr += 50000; }
        if (ptr > 0) { strs.push(String.fromCharCode.apply(null, tdata.slice(ptr))); } else { strs.push(String.fromCharCode.apply(null, tdata)); }
        tile.src = 'data:image/jpeg;base64,' + btoa(strs.join(''));
        tile.onload = function () {
            //console.log('DecodeTile #' + this.xcount);
            if ((obj.Canvas != null) && (obj.KillDraw < r) && (obj.State != 0)) {
                obj.PendingOperations.push([r, 2, tile, X, Y]);
                while (obj.DoPendingOperations()) { }
            } else {
                obj.PendingOperations.push([r, 0]);
            }
        }
        tile.onerror = function () { console.log('DecodeTileError'); obj.PendingOperations.push([r, 0]); if (obj.State != 0) { while (obj.DoPendingOperations()) { } } }
    }

    obj.DoPendingOperations = function () {
        if (obj.PendingOperations.length == 0) return false;
        for (var i = 0; i < obj.PendingOperations.length; i++) { // && KillDraw < tilesDrawn
            var Msg = obj.PendingOperations[i];
            if (Msg[0] == (obj.TilesDrawn + 1)) {
                if (obj.onPreDrawImage != null) obj.onPreDrawImage(); // Notify that we are about to draw on the canvas.
                if (Msg[1] == 1) { obj.ProcessCopyRectMsg(Msg[2]); }
                else if (Msg[1] == 2) { obj.Canvas.drawImage(Msg[2], obj.rotX(Msg[3], Msg[4]), obj.rotY(Msg[3], Msg[4])); delete Msg[2]; }
                obj.PendingOperations.splice(i, 1);
                obj.TilesDrawn++;
                if ((obj.TilesDrawn == obj.tilesReceived) && (obj.KillDraw < obj.TilesDrawn)) { obj.KillDraw = obj.TilesDrawn = obj.tilesReceived = 0; }
                return true;
            }
        }
        if (obj.oldie && obj.PendingOperations.length > 0) { obj.TilesDrawn++; }
        return false;
    }

    obj.ProcessCopyRectMsg = function (str) {
        var SX = ((str.charCodeAt(0) & 0xFF) << 8) + (str.charCodeAt(1) & 0xFF);
        var SY = ((str.charCodeAt(2) & 0xFF) << 8) + (str.charCodeAt(3) & 0xFF);
        var DX = ((str.charCodeAt(4) & 0xFF) << 8) + (str.charCodeAt(5) & 0xFF);
        var DY = ((str.charCodeAt(6) & 0xFF) << 8) + (str.charCodeAt(7) & 0xFF);
        var WIDTH = ((str.charCodeAt(8) & 0xFF) << 8) + (str.charCodeAt(9) & 0xFF);
        var HEIGHT = ((str.charCodeAt(10) & 0xFF) << 8) + (str.charCodeAt(11) & 0xFF);
        obj.Canvas.drawImage(Canvas.canvas, SX, SY, WIDTH, HEIGHT, DX, DY, WIDTH, HEIGHT);
    }

    obj.SendUnPause = function () {
        if (obj.debugmode > 1) { console.log('SendUnPause'); }
        //obj.xxStateChange(3);
        obj.send(String.fromCharCode(0x00, 0x08, 0x00, 0x05, 0x00));
    }

    obj.SendPause = function () {
        if (obj.debugmode > 1) { console.log('SendPause'); }
        //obj.xxStateChange(2);
        obj.send(String.fromCharCode(0x00, 0x08, 0x00, 0x05, 0x01));
    }

    obj.SendCompressionLevel = function (type, level, scaling, frametimer) { // Type: 1 = JPEG, 2 = PNG, 3 = TIFF, 4 = WebP
        obj.ImageType = type;
        if (level) { obj.CompressionLevel = level; }
        if (scaling) { obj.ScalingLevel = scaling; }
        if (frametimer) { obj.FrameRateTimer = frametimer; }
        obj.send(String.fromCharCode(0x00, 0x05, 0x00, 0x0A, type, obj.CompressionLevel) + obj.shortToStr(obj.ScalingLevel) + obj.shortToStr(obj.FrameRateTimer));
    }

    obj.SendRefresh = function () {
        obj.send(String.fromCharCode(0x00, 0x06, 0x00, 0x04));
    }

    //
    // H.264 video (MNG_KVM_VIDEO = 91)
    // Layout: [u16 91][u16 size][u8 codec, 1 = H.264 Annex-B][u8 flags, 1 = KEY, 2 = RESET][u16 0][u32 timestamp ms][Annex-B access unit]
    //

    function videoLog(msg) { console.log('KVM-Video: ' + msg); }
    function videoHex2(x) { return ('0' + x.toString(16).toUpperCase()).slice(-2); }
    var videoLastConfig = null; // Last logged decoder configuration

    // Parse an SPS NAL unit (starting with the NAL header byte). Returns { codec, profile, level, codedWidth, codedHeight, width, height }.
    function videoParseSpsNal(nal) {
        if (nal.length < 4) return null;
        var r = { codec: 'avc1.' + videoHex2(nal[1]) + videoHex2(nal[2]) + videoHex2(nal[3]), profile: nal[1], level: nal[3], codedWidth: 0, codedHeight: 0, width: 0, height: 0 };

        // Remove the emulation prevention bytes
        var rbsp = [], zeros = 0, pos = 0;
        for (var i = 4; i < nal.length; i++) {
            var b = nal[i];
            if ((zeros >= 2) && (b == 3)) { zeros = 0; continue; }
            rbsp.push(b);
            zeros = ((b == 0) ? (zeros + 1) : 0);
        }
        function u(n) { var v = 0; for (var k = 0; k < n; k++) { if ((pos >> 3) >= rbsp.length) { throw 'eof'; } v = (v * 2) + ((rbsp[pos >> 3] >> (7 - (pos & 7))) & 1); pos++; } return v; }
        function ue() { var z = 0; while (u(1) == 0) { if (++z > 31) { throw 'bad'; } } return (Math.pow(2, z) - 1 + u(z)); }
        function se() { var k = ue(); return ((k & 1) ? ((k + 1) / 2) : -(k / 2)); }

        try {
            var chromaFormat = 1, separateColourPlane = 0;
            ue(); // seq_parameter_set_id
            if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].indexOf(r.profile) >= 0) {
                chromaFormat = ue();
                if (chromaFormat == 3) { separateColourPlane = u(1); }
                ue(); ue(); u(1); // bit_depth_luma_minus8, bit_depth_chroma_minus8, qpprime_y_zero_transform_bypass_flag
                if (u(1) == 1) { // seq_scaling_matrix_present_flag
                    for (var i = 0; i < ((chromaFormat != 3) ? 8 : 12); i++) {
                        if (u(1) == 1) { // seq_scaling_list_present_flag
                            var size = ((i < 6) ? 16 : 64), last = 8, next = 8;
                            for (var j = 0; j < size; j++) { if (next != 0) { next = (last + se() + 256) % 256; } last = ((next == 0) ? last : next); }
                        }
                    }
                }
            }
            ue(); // log2_max_frame_num_minus4
            var pocType = ue();
            if (pocType == 0) { ue(); } // log2_max_pic_order_cnt_lsb_minus4
            else if (pocType == 1) { u(1); se(); se(); var n = ue(); for (var i = 0; i < n; i++) { se(); } }
            ue(); u(1); // max_num_ref_frames, gaps_in_frame_num_value_allowed_flag
            var wmbs = ue() + 1, hmap = ue() + 1, frameMbsOnly = u(1);
            if (frameMbsOnly == 0) { u(1); } // mb_adaptive_frame_field_flag
            u(1); // direct_8x8_inference_flag
            r.codedWidth = r.width = wmbs * 16;
            r.codedHeight = r.height = (2 - frameMbsOnly) * hmap * 16;
            if (u(1) == 1) { // frame_cropping_flag
                var cl = ue(), cr = ue(), ct = ue(), cb = ue();
                var cux = 1, cuy = (2 - frameMbsOnly);
                if ((separateColourPlane == 0) && (chromaFormat != 0)) { cux = ((chromaFormat == 3) ? 1 : 2); cuy = ((chromaFormat == 1) ? 2 : 1) * (2 - frameMbsOnly); }
                r.width -= (cux * (cl + cr));
                r.height -= (cuy * (ct + cb));
            }
        } catch (ex) { r.codedWidth = r.codedHeight = r.width = r.height = 0; } // Keep the codec string even if the size can't be parsed
        return r;
    }

    // Find the SPS in an Annex-B access unit and parse it. Never trust a codec advertised by the device, always use the in-band SPS.
    obj.parseH264Sps = function (data) {
        var len = data.length, i = 0;
        while ((i + 3) < len) {
            if ((data[i] == 0) && (data[i + 1] == 0) && (data[i + 2] == 1)) {
                var nal = i + 3, type = (data[nal] & 0x1F);
                if (type == 7) {
                    var end = nal + 1;
                    while (((end + 2) < len) && !((data[end] == 0) && (data[end + 1] == 0) && (data[end + 2] <= 1))) { end++; }
                    if ((end + 2) >= len) { end = len; }
                    return videoParseSpsNal(data.subarray(nal, end));
                }
                if ((type == 1) || (type == 5)) return null; // Reached the slice data, the SPS must come before it
                i = nal;
            } else { i++; }
        }
        return null;
    }

    // Ask the device for a key frame, at most once per second. A request within that second is deferred, it is sent if still waiting for a key frame then.
    function videoRequestKey(reason) {
        var now = Date.now(), delta = now - obj.videoLastRefresh;
        if ((delta >= 0) && (delta < 1000)) {
            if (obj.videoRefreshTimer == null) { obj.videoRefreshTimer = setTimeout(function () { obj.videoRefreshTimer = null; if ((obj.State != 0) && obj.videoWaitKey) { videoRequestKey(reason); } }, 1000 - delta); }
            return;
        }
        if (obj.videoRefreshTimer != null) { clearTimeout(obj.videoRefreshTimer); obj.videoRefreshTimer = null; }
        obj.videoLastRefresh = now;
        if ((obj.debugmode > 0)) { videoLog('Requesting key frame (' + reason + ')'); }
        obj.SendRefresh();
    }

    function videoUnsupported(codec) {
        if (codec) { obj.videoUnsupportedCodec = codec; }
        if (obj.videoUnsupportedShown) return;
        obj.videoUnsupportedShown = true;
        var msg = "This device requires a browser with H.264 (WebCodecs) support";
        videoLog(msg + (codec ? (' (' + codec + ' not supported)') : ''));
        if (obj.parent && obj.parent.setConsoleMessage) { obj.parent.setConsoleMessage(msg); } // Text only, like the agent alerts
        if (obj.onVideoUnsupported != null) { obj.onVideoUnsupported(obj, codec); }
    }

    function videoFireIdle() {
        if (obj.videoIdleTimer != null) { clearTimeout(obj.videoIdleTimer); obj.videoIdleTimer = null; }
        var w = obj.videoIdleWaiters;
        obj.videoIdleWaiters = [];
        for (var i = 0; i < w.length; i++) { try { w[i](); } catch (ex) { console.log(ex); } }
    }

    function videoOutput(decoder, frame) {
        try {
            if ((decoder === obj.videoDecoder) && (obj.State != 0) && (obj.Canvas != null)) {
                if (obj.onPreDrawImage != null) obj.onPreDrawImage(); // Notify that we are about to draw on the canvas.
                // Same transform path as tiles. When rotated by 90 or 270 degrees, ScreenWidth/ScreenHeight are swapped, the frame is drawn at desktop size.
                var rot = ((obj.rotation & 1) != 0);
                obj.Canvas.drawImage(frame, obj.rotX(0, 0), obj.rotY(0, 0), rot ? obj.ScreenHeight : obj.ScreenWidth, rot ? obj.ScreenWidth : obj.ScreenHeight);
            }
        } catch (ex) { videoLog('Draw error: ' + ex); }
        frame.close();
        if (decoder === obj.videoDecoder) {
            obj.videoGotOutput = true;
            if (obj.videoPending > 0) { obj.videoPending--; }
            if (obj.videoPending == 0) { videoFireIdle(); } else if (obj.videoIdleWaiters.length > 0) { videoArmIdleTimer(); }
        }
    }

    function videoError(decoder, e) {
        if (decoder !== obj.videoDecoder) return;
        var codec = obj.videoCodecStr;
        videoLog('Decoder error: ' + (e ? (e.name + ', ' + e.message) : 'unknown') + ', codec ' + codec);
        obj.ResetVideo();
        if (e && (e.name == 'NotSupportedError')) { videoUnsupported(codec); } else { videoRequestKey('decoder error'); }
    }

    function videoConfigure(info) {
        obj.ResetVideo();
        var decoder = null, config = { codec: info.codec, optimizeForLatency: true }; // Annex-B: no description
        if ((info.codedWidth > 0) && (info.codedHeight > 0)) { config.codedWidth = info.codedWidth; config.codedHeight = info.codedHeight; }
        try {
            decoder = new VideoDecoder({ output: function (frame) { videoOutput(decoder, frame); }, error: function (e) { videoError(decoder, e); } });
            decoder.configure(config);
        } catch (ex) {
            videoLog('Decoder configure failed: ' + ex);
            if (decoder != null) { try { decoder.close(); } catch (ex2) { } }
            videoUnsupported(info.codec);
            return false;
        }
        obj.videoDecoder = decoder;
        obj.videoCodecStr = info.codec;
        obj.videoCodedWidth = info.codedWidth;
        obj.videoCodedHeight = info.codedHeight;
        var cfg = info.codec + ', coded ' + info.codedWidth + 'x' + info.codedHeight + ', display ' + info.width + 'x' + info.height;
        if ((obj.debugmode > 0) && (cfg != videoLastConfig)) { videoLog('Decoder configured: ' + cfg); } // Reconfigured after every stream reset, only log changes
        videoLastConfig = cfg;
        return true;
    }

    obj.ProcessVideoMsg = function (view, cmdsize) {
        if ((cmdsize < 12) || (view.byteLength < cmdsize)) return;
        var codec = view[4], flags = view[5], key = ((flags & 1) != 0);
        var ts = (view[8] * 0x1000000) + (view[9] << 16) + (view[10] << 8) + view[11];
        obj.videoActive = true;
        if (obj.debugmode > 2) { videoLog('Frame ' + (key ? 'KEY' : 'delta') + ((flags & 2) ? ' RESET' : '') + ', ' + (cmdsize - 12) + ' bytes, ts ' + ts + ', queue ' + ((obj.videoDecoder != null) ? obj.videoDecoder.decodeQueueSize : '-') + ', pending ' + obj.videoPending); }
        if (codec != 1) { if ((obj.debugmode > 0)) { videoLog('Unsupported video codec ' + codec); } return; }
        obj.EnableVideo(); // No-op if already enabled
        if (obj.videoCodecs.indexOf('h264') == -1) { videoUnsupported(null); return; }
        if (obj.FirstDraw) obj.onResize();
        if ((flags & 2) != 0) { obj.ResetVideo(); } // RESET, stream restart
        if (obj.videoWaitKey && !key) { if (obj.debugmode > 2) { videoLog('Delta frame dropped, waiting for key frame'); } return; }
        var data = view.subarray(12, cmdsize);
        if (key) {
            var info = obj.parseH264Sps(data);
            if (info == null) {
                if (obj.videoDecoder == null) { if ((obj.debugmode > 0)) { videoLog('Key frame without SPS dropped'); } obj.videoWaitKey = true; videoRequestKey('no SPS'); return; }
            } else if ((obj.videoDecoder == null) || (info.codec != obj.videoCodecStr) || (info.codedWidth != obj.videoCodedWidth) || (info.codedHeight != obj.videoCodedHeight)) {
                if (info.codec === obj.videoUnsupportedCodec) return; // Already known not to work in this browser
                if (videoConfigure(info) == false) return;
            }
            obj.videoWaitKey = false;
        } else if (obj.videoDecoder == null) {
            obj.videoWaitKey = true;
            return;
        } else if (obj.videoBacklogDrop && obj.videoGotOutput && (obj.videoDecoder.decodeQueueSize > 8)) {
            // The decoder can't keep up, drop delta frames until the next key frame. Not before its first output: a late joiner gets a whole GOP at once.
            if ((obj.debugmode > 0)) { videoLog('Decoder backlog (' + obj.videoDecoder.decodeQueueSize + '), dropping frames until the next key frame'); }
            obj.videoWaitKey = true;
            videoRequestKey('backlog');
            return;
        }
        try {
            obj.videoDecoder.decode(new EncodedVideoChunk({ type: (key ? 'key' : 'delta'), timestamp: ts * 1000, data: data }));
            obj.videoPending++;
        } catch (ex) {
            videoLog('Decode error: ' + ex);
            obj.ResetVideo();
            videoRequestKey('decode exception');
        }
    }

    // Close the decoder. It is configured again from the next key frame. Used on screen size change, stream reset, disconnect and by the player on restart/seek.
    obj.ResetVideo = function () {
        var decoder = obj.videoDecoder;
        obj.videoDecoder = null;
        if ((decoder != null) && (decoder.state != 'closed')) { try { decoder.close(); } catch (ex) { } }
        obj.videoCodecStr = null;
        obj.videoCodedWidth = obj.videoCodedHeight = 0;
        obj.videoWaitKey = true;
        obj.videoGotOutput = false;
        obj.videoPending = 0;
        videoFireIdle();
    }

    // Call func once all frames given to the decoder have been drawn (immediately if there is no video). Used by the player to pace WebM export and seek.
    obj.whenVideoIdle = function (func) {
        if ((obj.videoDecoder == null) || (obj.videoPending <= 0)) { func(); return; }
        obj.videoIdleWaiters.push(func);
        videoArmIdleTimer();
    }

    // Safety net: a decoder may hold frames back (reordering), don't wait forever when no frame was output for 500ms.
    function videoArmIdleTimer() {
        if (obj.videoIdleTimer != null) { clearTimeout(obj.videoIdleTimer); }
        obj.videoIdleTimer = setTimeout(function () { obj.videoIdleTimer = null; obj.videoPending = 0; videoFireIdle(); }, 500);
    }

    obj.ProcessScreenMsg = function (width, height) {
        if (obj.debugmode > 0) { console.log('ScreenSize: ' + width + ' x ' + height); }
        if ((obj.ScreenWidth == width) && (obj.ScreenHeight == height)) return; // Ignore change if screen is same size.
        obj.Canvas.setTransform(1, 0, 0, 1, 0, 0);
        obj.rotation = 0;
        obj.FirstDraw = true;
        obj.ResetVideo(); // The decoder is configured again from the next key frame
        obj.ScreenWidth = obj.width = width;
        obj.ScreenHeight = obj.height = height;
        obj.KillDraw = obj.tilesReceived;
        while (obj.PendingOperations.length > 0) { obj.PendingOperations.shift(); }
        obj.SendCompressionLevel(obj.ImageType);
        obj.SendUnPause();
        obj.SendRemoteInputLock(2); // Query input lock state
        // No need to event the display size change now, it will be evented on first draw.
        if (obj.onScreenSizeChange != null) { obj.onScreenSizeChange(obj, obj.ScreenWidth, obj.ScreenHeight, obj.CanvasId); }
    }

    obj.ProcessBinaryCommand = function (cmd, cmdsize, view) {
        var X, Y;
        if ((cmd == 3) || (cmd == 4) || (cmd == 7)) { X = (view[4] << 8) + view[5]; Y = (view[6] << 8) + view[7]; }
        if (obj.debugmode > 2) { console.log('CMD', cmd, cmdsize, X, Y); }

        // Record the command if needed
        // H.264 video is only recorded from a key frame onwards (see StartRecording)
        if ((obj.recordedData != null) && (cmd == 91) && obj.recordWaitKey && (cmdsize >= 12) && ((view[5] & 1) != 0)) { obj.recordWaitKey = false; }
        if ((obj.recordedData != null) && ((cmd != 91) || (obj.recordWaitKey == false))) {
            // Fix for view being too large for String.fromCharCode.apply()
            var chunkSize = 10000;
            let result = '';
            for (let i = 0; i < view.length; i += chunkSize) { result += String.fromCharCode.apply(null, view.slice(i, i + chunkSize)); }
            if (cmd == 91) {
                // Video: [27][8][u32 size][91][0] + payload for jumbo, else [91][size] + payload. The view of an unwrapped jumbo has no inner size.
                if (cmdsize > 65000) {
                    obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(27) + obj.shortToStr(8) + obj.intToStr(cmdsize) + obj.shortToStr(cmd) + obj.shortToStr(0) + result.substring(4)));
                } else {
                    obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(cmd) + obj.shortToStr(cmdsize) + result.substring(4)));
                }
            } else if (cmdsize > 65000) {
                obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(27) + obj.shortToStr(8) + obj.intToStr(cmdsize) + obj.shortToStr(cmd) + obj.shortToStr(0) + obj.shortToStr(0) + obj.shortToStr(0) + result));
            } else {
                obj.recordedData.push(recordingEntry(2, 1, result));
            }
        }

        switch (cmd) {
            case 3: // Tile
                if (obj.FirstDraw) obj.onResize();
                //console.log('TILE', X, Y, cmdsize);
                obj.ProcessPictureMsg(view.slice(4), X, Y);
                break;
            case 91: // MNG_KVM_VIDEO, H.264 access unit
                obj.ProcessVideoMsg(view, cmdsize);
                break;
            case 7: // Screen size
                obj.ProcessScreenMsg(X, Y);
                obj.SendKeyMsgKC(obj.KeyAction.UP, 16); // Shift
                obj.SendKeyMsgKC(obj.KeyAction.UP, 17); // Ctrl
                obj.SendKeyMsgKC(obj.KeyAction.UP, 18); // Alt
                obj.SendKeyMsgKC(obj.KeyAction.UP, 91); // Left-Windows
                obj.SendKeyMsgKC(obj.KeyAction.UP, 92); // Right-Windows
                obj.SendKeyMsgKC(obj.KeyAction.UP, 16); // Shift
                obj.send(String.fromCharCode(0x00, 0x0E, 0x00, 0x04));
                break;
            case 11: // GetDisplays (TODO)
                var selectedDisplay = 0, displays = {}, dcount = (view[4] << 8) + view[5];
                if (dcount > 0) {
                    // Many displays present
                    selectedDisplay = (view[6 + (dcount * 2)] << 8) + view[7 + (dcount * 2)];
                    for (var i = 0; i < dcount; i++) {
                        var disp = (view[6 + (i * 2)] << 8) + view[7 + (i * 2)];
                        if (disp == 65535) { displays[disp] = 'All Displays'; } else { displays[disp] = 'Display ' + disp; }
                    }
                }
                //console.log('Get Displays', displays, selectedDisplay, rstr2hex(str));
                obj.displays = displays; obj.selectedDisplay = selectedDisplay;
                if (obj.onDisplayinfo != null) { obj.onDisplayinfo(obj, displays, selectedDisplay); }
                break;
            case 12: // SetDisplay
                //console.log('SetDisplayConfirmed');
                break;
            case 14: // KVM_INIT_TOUCH
                obj.touchenabled = 1;
                obj.TouchArray = {};
                if (obj.onTouchEnabledChanged != null) obj.onTouchEnabledChanged(obj.touchenabled);
                break;
            case 15: // KVM_TOUCH
                obj.TouchArray = {};
                break;
            case 17: // MNG_KVM_MESSAGE
                var str = String.fromCharCode.apply(null, view.slice(4));
                console.log('Got KVM Message: ' + str);
                if (obj.onMessage != null) obj.onMessage(str, obj);
                break;
            case 18: // MNG_KVM_KEYSTATE
                if ((cmdsize != 5) || (obj.KeyboardState == view[4])) break;
                obj.KeyboardState = view[4]; // 1 = NumLock, 2 = ScrollLock, 4 = CapsLock
                if (obj.onKeyboardStateChanged) { obj.onKeyboardStateChanged(obj, obj.KeyboardState); }
                console.log('MNG_KVM_KEYSTATE:' + ((obj.KeyboardState & 1) ? ' NumLock' : '') + ((obj.KeyboardState & 2) ? ' ScrollLock' : '') + ((obj.KeyboardState & 4) ? ' CapsLock' : ''));
                break;
            case 65: // Alert
                var str = String.fromCharCode.apply(null, view.slice(4));
                if (str[0] != '.') {
                    console.log(str); //alert('KVM: ' + str);
                    if (obj.parent && obj.parent.setConsoleMessage) { obj.parent.setConsoleMessage(str); }
                } else {
                    console.log('KVM: ' + str.substring(1));
                }
                break;
            case 82: // DISPLAY LOCATION & SIZE
                if ((cmdsize < 4) || (((cmdsize - 4) % 10) != 0)) break;
                var screenCount = ((cmdsize - 4) / 10), screenInfo = {}, ptr = 4;
                for (var i = 0; i < screenCount; i++) { screenInfo[(view[ptr + 0] << 8) + view[ptr + 1]] = { x: ((view[ptr + 2] << 8) + view[ptr + 3]), y: ((view[ptr + 4] << 8) + view[ptr + 5]), w: ((view[ptr + 6] << 8) + view[ptr + 7]), h: ((view[ptr + 8] << 8) + view[ptr + 9]) }; ptr += 10; }
                //console.log('ScreenInfo', JSON.stringify(screenInfo, null, 2));
                break;
            case 87: // MNG_KVM_INPUT_LOCK
                if (cmdsize != 5) break;
                if ((obj.RemoteInputLock == null) || (obj.RemoteInputLock !== (view[4] != 0))) {
                    obj.RemoteInputLock = (view[4] != 0);
                    if (obj.onRemoteInputLockChanged) { obj.onRemoteInputLockChanged(obj, obj.RemoteInputLock); }
                }
                break;
            case 88: // MNG_KVM_MOUSE_CURSOR
                if ((cmdsize != 5) || (obj.stopInput)) break;
                var cursorNum = view[4];
                if (cursorNum > mouseCursors.length) { cursorNum = 0; }
                xMouseCursorCurrent = mouseCursors[cursorNum];
                if (xMouseCursorActive) { obj.CanvasId.style.cursor = xMouseCursorCurrent; }
                break;
            default:
                console.log('Unknown command', cmd, cmdsize);
                break;
        }

    }
    
    // Keyboard and Mouse I/O.
    obj.MouseButton = { "NONE": 0x00, "LEFT": 0x02, "RIGHT": 0x08, "MIDDLE": 0x20 };
    obj.KeyAction = { "NONE": 0, "DOWN": 1, "UP": 2, "SCROLL": 3, "EXUP": 4, "EXDOWN": 5, "DBLCLICK": 6 };
    obj.InputType = { "KEY": 1, "MOUSE": 2, "CTRLALTDEL": 10, "TOUCH": 15, "KEYUNICODE": 85 };
    obj.Alternate = 0;

    var convertKeyCodeTable = {
        "Pause": 19,
        "CapsLock": 20,
        "Space": 32,
        "Quote": 222,
        "Minus": 189,
        "NumpadMultiply": 106,
        "NumpadAdd": 107,
        "PrintScreen": 44,
        "Comma": 188,
        "NumpadSubtract": 109,
        "NumpadDecimal": 110,
        "Period": 190,
        "Slash": 191,
        "NumpadDivide": 111,
        "Semicolon": 186,
        "Equal": 187,
        "OSLeft": 91,
        "BracketLeft": 219,
        "OSRight": 91,
        "Backslash": 220,
        "BracketRight": 221,
        "ContextMenu": 93,
        "Backquote": 192,
        "NumLock": 144,
        "ScrollLock": 145,
        "Backspace": 8,
        "Tab": 9,
        "Enter": 13,
        "NumpadEnter": 13,
        "Escape": 27,
        "Delete": 46,
        "Home": 36,
        "PageUp": 33,
        "PageDown": 34,
        "ArrowLeft": 37,
        "ArrowUp": 38,
        "ArrowRight": 39,
        "ArrowDown": 40,
        "End": 35,
        "Insert": 45,
        "F1": 112,
        "F2": 113,
        "F3": 114,
        "F4": 115,
        "F5": 116,
        "F6": 117,
        "F7": 118,
        "F8": 119,
        "F9": 120,
        "F10": 121,
        "F11": 122,
        "F12": 123,
        "ShiftLeft": 16,
        "ShiftRight": 16,
        "ControlLeft": 17,
        "ControlRight": 17,
        "AltLeft": 18,
        "AltRight": 18,
        "MetaLeft": 91,
        "MetaRight": 92,
        "VolumeMute": 181
        //"LaunchMail": 
        //"LaunchApp1":
        //"LaunchApp2":
        //"BrowserStop":
        //"MediaStop":
        //"MediaTrackPrevious":
        //"MediaTrackNext":
        //"MediaPlayPause":
        //"MediaSelect":
    }

    function convertKeyCode(e) {
        if (e.code.startsWith('Key') && e.code.length == 4) { return e.code.charCodeAt(3); }
        if (e.code.startsWith('Digit') && e.code.length == 6) { return e.code.charCodeAt(5); }
        if (e.code.startsWith('Numpad') && e.code.length == 7) { return e.code.charCodeAt(6) + 48; }
        return convertKeyCodeTable[e.code];
    }

    var extendedKeyTable = ['AltRight', 'ControlRight', 'Home', 'End', 'Insert', 'Delete', 'PageUp', 'PageDown', 'NumpadDivide', 'NumpadEnter', 'NumLock', 'Pause'];
    obj.SendKeyMsg = function (action, event) {
        if (action == null) return;
        if (!event) { event = window.event; }

        var extendedKey = false; // Test feature, add ?extkeys=1 to url to use.

        if ((obj.UseExtendedKeyFlag || (urlargs.extkeys == 1)) && (typeof event.code == 'string') && (event.code.startsWith('Arrow') || (extendedKeyTable.indexOf(event.code) >= 0))) {
            extendedKey = true; 
        }

        if (obj.isWindowsBrowser) {
            if( obj.checkAltGr(obj, event, action) ) {
              return;
            }; 
        }

        if ((obj.UseExtendedKeyFlag || (urlargs.extkeys == 1)) && ((event.code == 'ShiftRight') || ((event.keyCode == 16) && (event.location == 2)))) {
            // Right Shift has its own scan code, not an extended Left Shift scan code.
            obj.SendKeyMsgKC(action, 161, false);
        } else if ((extendedKey == false) && event.code && (event.code.startsWith('NumPad') == false) && (obj.localKeyMap == false)) {
            // Convert "event.code" into a scancode. This works the same regardless of the keyboard language.
            // Older browsers will not support this.
            var kc = convertKeyCode(event);
            if (kc != null) { obj.SendKeyMsgKC(action, kc, extendedKey); }
        } else {
            // Use this keycode, this works best with "US-EN" keyboards.
            // Older browser support this.
            var kc = event.keyCode;
            if (kc == 0x3B) { kc = 0xBA; } // Fix the ';' key
            else if (kc == 173) { kc = 189; } // Fix the '-' key for Firefox
            else if (kc == 61) { kc = 187; } // Fix the '=' key for Firefox
            obj.SendKeyMsgKC(action, kc, extendedKey);
        }
    }

    const ControlLeftKc = 17;
    const AltGrKc = 225;
    //return true: Key is alredy handled. 
    obj.checkAltGr = function (obj, event, action) {
        // Windows doesn't have a proper AltGr, but handles it using
        // fake Ctrl+Alt. However the remote end might not be Windows,
        // so we need to merge those into a single AltGr event. We
        // detect this case by seeing the two key events directly after
        // each other with a very short time between them (<50ms).
        if (obj._altGrArmed) {
            obj._altGrArmed = false;
            clearTimeout(obj._altGrTimeout);
            var deferredCtrlDown = obj._altGrDeferredDown;
            obj._altGrDeferredDown = false;

            if ((event.code === "AltRight") &&  ((event.timeStamp - obj._altGrCtrlTime) < 50)) {
                //AltGr detected.
                obj.SendKeyMsgKC( action, AltGrKc, false);
                return true;
            } 

            // Not an AltGr sequence: flush the deferred ControlLeft keydown BEFORE processing
            // this event, so the remote sees Ctrl go down first. Previously it was dropped
            // here, which lost fast Left-Ctrl taps and delivered "C before Ctrl" on a quick
            // Ctrl+C (issue #6491).
            if (deferredCtrlDown) {
                obj.SendKeyMsgKC( 1, ControlLeftKc, false);
            }
        }

        // Possible start of AltGr sequence? 
        // NOTE: `in` on an array tests INDICES, not membership — must be indexOf. Arming on
        // keyup (no timer, falls through to return false so the keyup still sends) is
        // intentional: it lets the AltRight keyup that follows merge into an AltGr keyup.
        if ((event.code === "ControlLeft") && (obj.pressedKeys.indexOf(ControlLeftKc) == -1)) {
          obj._altGrArmed = true;
            obj._altGrCtrlTime = event.timeStamp;
          if( action == 1 ) {
            obj._altGrDeferredDown = true;
            obj._altGrTimeout = setTimeout(obj._handleAltGrTimeout.bind(obj), 100);
            return true;
          }
        }
        return false;
    }

    obj._handleAltGrTimeout = function () { //Windows and no Ctrl+Alt -> send only Ctrl.
        obj._altGrArmed = false;
        obj._altGrDeferredDown = false;
        clearTimeout(obj._altGrTimeout);
        obj.SendKeyMsgKC( 1, ControlLeftKc, false); // (KeyDown, "ControlLeft", false)
    }

    // Send remote input lock. 0 = Unlock, 1 = Lock, 2 = Query
    obj.SendRemoteInputLock = function (code) { obj.send(String.fromCharCode(0x00, 87, 0x00, 0x05, code)); }

    obj.SendMessage = function (msg) {
        if (obj.State == 3) obj.send(String.fromCharCode(0x00, 0x11) + obj.shortToStr(4 + msg.length) + msg); // 0x11 = 17 MNG_KVM_MESSAGE
    }

    obj.SendKeyMsgKC = function (action, kc, extendedKey) {
        if (obj.State != 3) return;
        if (typeof action == 'object') { for (var i in action) { obj.SendKeyMsgKC(action[i][0], action[i][1], action[i][2]); } }
        else {
            if (action == 1) { // Key Down
                if (obj.pressedKeys.indexOf(kc) == -1) { obj.pressedKeys.unshift(kc); } // Add key press to start of array
            } else if (action == 2) { // Key Up
                var i = obj.pressedKeys.indexOf(kc);
                if (i != -1) { obj.pressedKeys.splice(i, 1); } // Remove the key press from the pressed array
            }
            if (obj.debugmode > 0) { console.log('Sending Key ' + kc + ', action ' + action); }

            var up = (action - 1);
            if (extendedKey) { if (up == 1) { up = 3; } else { up = 4; } }
            obj.send(String.fromCharCode(0x00, obj.InputType.KEY, 0x00, 0x06, up, kc));
        }
    }

    obj.SendStringUnicode = function (str) {
        if (obj.State != 3) return;
        for (var i = 0; i < str.length; i++) {
            obj.send(String.fromCharCode(0x00, obj.InputType.KEYUNICODE, 0x00, 0x07, 0) + ShortToStr(str.charCodeAt(i)));
            obj.send(String.fromCharCode(0x00, obj.InputType.KEYUNICODE, 0x00, 0x07, 1) + ShortToStr(str.charCodeAt(i)));
        }
    }

    obj.SendKeyUnicode = function (action, val) {
        if (obj.State != 3) return;
        if (obj.debugmode > 0) { console.log('Sending UnicodeKey ' + val + ', action ' + action); }
        obj.send(String.fromCharCode(0x00, obj.InputType.KEYUNICODE, 0x00, 0x07, (action - 1)) + ShortToStr(val));
    }

    obj.sendcad = function() { obj.SendCtrlAltDelMsg(); }

    obj.SendCtrlAltDelMsg = function () {
        if (obj.State == 3) { obj.send(String.fromCharCode(0x00, obj.InputType.CTRLALTDEL, 0x00, 0x04)); }
    }

    obj.SendEscKey = function () {
        if (obj.State == 3) obj.send(String.fromCharCode(0x00, obj.InputType.KEY, 0x00, 0x06, 0x00, 0x1B, 0x00, obj.InputType.KEY, 0x00, 0x06, 0x01, 0x1B));
    }

    obj.SendStartMsg = function () {
        obj.SendKeyMsgKC(obj.KeyAction.EXDOWN, 0x5B); // L-Windows
        obj.SendKeyMsgKC(obj.KeyAction.EXUP, 0x5B); // L-Windows
    }

    obj.SendCharmsMsg = function () {
        obj.SendKeyMsgKC(obj.KeyAction.EXDOWN, 0x5B); // L-Windows
        obj.SendKeyMsgKC(obj.KeyAction.DOWN, 67); // C
        obj.SendKeyMsgKC(obj.KeyAction.UP, 67); // C
        obj.SendKeyMsgKC(obj.KeyAction.EXUP, 0x5B); // L-Windows
    }

    obj.SendTouchMsg1 = function (id, flags, x, y) {
        if (obj.State == 3) obj.send(String.fromCharCode(0x00, obj.InputType.TOUCH) + obj.shortToStr(14) + String.fromCharCode(0x01, id) + obj.intToStr(flags) + obj.shortToStr(x) + obj.shortToStr(y));
    }

    obj.SendTouchMsg2 = function (id, flags) {
        var msg = '';
        var flags2;
        var str = "TOUCHSEND: ";
        for (var k in obj.TouchArray) {
            if (k == id) { flags2 = flags; } else {
                if (obj.TouchArray[k].f == 1) { flags2 = 0x00010000 | 0x00000002 | 0x00000004; obj.TouchArray[k].f = 3; str += "START" + k; } // POINTER_FLAG_DOWN
                else if (obj.TouchArray[k].f == 2) { flags2 = 0x00040000; str += "STOP" + k; } // POINTER_FLAG_UP
                else flags2 = 0x00000002 | 0x00000004 | 0x00020000; // POINTER_FLAG_UPDATE
            }
            msg += String.fromCharCode(k) + obj.intToStr(flags2) + obj.shortToStr(obj.TouchArray[k].x) + obj.shortToStr(obj.TouchArray[k].y);
            if (obj.TouchArray[k].f == 2) delete obj.TouchArray[k];
        }
        if (obj.State == 3) obj.send(String.fromCharCode(0x00, obj.InputType.TOUCH) + obj.shortToStr(5 + msg.length) + String.fromCharCode(0x02) + msg);
        if (Object.keys(obj.TouchArray).length == 0 && obj.touchtimer != null) { clearInterval(obj.touchtimer); obj.touchtimer = null; }
    }

    obj.SendMouseMsg = function (Action, event) {
        if (obj.State != 3) return;
        if (Action != null && obj.Canvas != null) {
            if (!event) { var event = window.event; }

            var ScaleFactorHeight = (obj.Canvas.canvas.height / obj.CanvasId.clientHeight);
            var ScaleFactorWidth = (obj.Canvas.canvas.width / obj.CanvasId.clientWidth);
            var Offsets = obj.GetPositionOfControl(obj.Canvas.canvas);
            var X = ((event.pageX - Offsets[0]) * ScaleFactorWidth);
            var Y = ((event.pageY - Offsets[1]) * ScaleFactorHeight);
            if (event.addx) { X += event.addx; }
            if (event.addy) { Y += event.addy; }

            if (X >= 0 && X <= obj.Canvas.canvas.width && Y >= 0 && Y <= obj.Canvas.canvas.height) {
                // Map the displayed (view-rotated) canvas position back to desktop coordinates,
                // like amt-desktop does; without this every rotated view sends wrong mouse positions.
                if (obj.rotation != 0) { var rotatedX = obj.crotX(X, Y); Y = obj.crotY(X, Y); X = rotatedX; }
                var Button = 0;
                var Delta = 0;
                if (Action == obj.KeyAction.UP || Action == obj.KeyAction.DOWN) {
                    if (event.which) { ((event.which == 1) ? (Button = obj.MouseButton.LEFT) : ((event.which == 2) ? (Button = obj.MouseButton.MIDDLE) : (Button = obj.MouseButton.RIGHT))); }
                    else if (typeof event.button == 'number') { ((event.button == 0) ? (Button = obj.MouseButton.LEFT) : ((event.button == 1) ? (Button = obj.MouseButton.MIDDLE) : (Button = obj.MouseButton.RIGHT))); }
                }
                else if (Action == obj.KeyAction.SCROLL) {
                    if (event.detail) { Delta = (-1 * (event.detail * 120)); } else if (event.wheelDelta) { Delta = (event.wheelDelta * 3); }
                }

                // Swap mouse buttons if needed
                if (obj.SwapMouse === true) {
                    if (Button == obj.MouseButton.LEFT) { Button = obj.MouseButton.RIGHT; }
                    else if (Button == obj.MouseButton.RIGHT) { Button = obj.MouseButton.LEFT; }
                }

                // Reverse mouse wheel if needed
                if (obj.ReverseMouseWheel) { Delta = -1 * Delta; }

                var MouseMsg = "";
                if (Action == obj.KeyAction.DBLCLICK) {
                    MouseMsg = String.fromCharCode(0x00, obj.InputType.MOUSE, 0x00, 0x0A, 0x00, 0x88, ((X / 256) & 0xFF), (X & 0xFF), ((Y / 256) & 0xFF), (Y & 0xFF));
                } else if (Action == obj.KeyAction.SCROLL) {
                    var deltaHigh = 0, deltaLow = 0;
                    if (Delta < 0) { deltaHigh = (255 - (Math.abs(Delta) >> 8)); deltaLow = (255 - (Math.abs(Delta) & 0xFF)); } else { deltaHigh = (Delta >> 8); deltaLow = (Delta & 0xFF); }
                    MouseMsg = String.fromCharCode(0x00, obj.InputType.MOUSE, 0x00, 0x0C, 0x00, 0x00, ((X / 256) & 0xFF), (X & 0xFF), ((Y / 256) & 0xFF), (Y & 0xFF), deltaHigh, deltaLow);
                } else {
                    MouseMsg = String.fromCharCode(0x00, obj.InputType.MOUSE, 0x00, 0x0A, 0x00, ((Action == obj.KeyAction.DOWN) ? Button : ((Button * 2) & 0xFF)), ((X / 256) & 0xFF), (X & 0xFF), ((Y / 256) & 0xFF), (Y & 0xFF));
                }

                if (obj.Action == obj.KeyAction.NONE) {
                    if (obj.Alternate == 0 || obj.ipad) { obj.send(MouseMsg); obj.Alternate = 1; } else { obj.Alternate = 0; }
                } else {
                    obj.send(MouseMsg);
                }
            }
        }
    }

    obj.GetDisplayNumbers = function () { obj.send(String.fromCharCode(0x00, 0x0B, 0x00, 0x04)); } // Get Terminal display
    obj.SetDisplay = function (number) { /*console.log('Set display', number);*/ obj.send(String.fromCharCode(0x00, 0x0C, 0x00, 0x06, number >> 8, number & 0xFF)); } // Set Terminal display
    obj.intToStr = function (x) { return String.fromCharCode((x >> 24) & 0xFF, (x >> 16) & 0xFF, (x >> 8) & 0xFF, x & 0xFF); }
    obj.shortToStr = function (x) { return String.fromCharCode((x >> 8) & 0xFF, x & 0xFF); }

    obj.onResize = function () {
        if (obj.ScreenWidth == 0 || obj.ScreenHeight == 0) return;
        if ((obj.Canvas.canvas.width == obj.ScreenWidth) && (obj.Canvas.canvas.height == obj.ScreenHeight)) return;
        if (obj.FirstDraw) {
            obj.Canvas.canvas.width = obj.ScreenWidth;
            obj.Canvas.canvas.height = obj.ScreenHeight;
            obj.Canvas.fillRect(0, 0, obj.ScreenWidth, obj.ScreenHeight);
            if (obj.onScreenSizeChange != null) { obj.onScreenSizeChange(obj, obj.ScreenWidth, obj.ScreenHeight, obj.CanvasId); }
        }
        obj.FirstDraw = false;
        if (obj.debugmode > 1) { console.log("onResize: " + obj.ScreenWidth + " x " + obj.ScreenHeight); }
    }

    obj.xxMouseInputGrab = false;
    obj.xxKeyInputGrab = false;
    obj.xxMouseMove = function (e) { if (obj.State == 3) obj.SendMouseMsg(obj.KeyAction.NONE, e); if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false; }
    obj.xxMouseUp = function (e) { if (obj.State == 3) obj.SendMouseMsg(obj.KeyAction.UP, e); if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false; }
    obj.xxMouseDown = function (e) { if (obj.State == 3) obj.SendMouseMsg(obj.KeyAction.DOWN, e); if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false; }
    obj.xxMouseDblClick = function (e) { if (obj.State == 3) obj.SendMouseMsg(obj.KeyAction.DBLCLICK, e); if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false; }
    obj.xxDOMMouseScroll = function (e) { if (obj.State == 3) { obj.SendMouseMsg(obj.KeyAction.SCROLL, e); return false; } return true; }
    obj.xxMouseWheel = function (e) { if (obj.State == 3) { obj.SendMouseMsg(obj.KeyAction.SCROLL, e); return false; } return true; }
    obj.xxKeyUp = function (e) {
        if ((e.key != 'Dead') && (obj.State == 3)) {
            if ((typeof e.key == 'string') && (e.key.length == 1) && (e.ctrlKey != true) && (e.altKey != true) && (obj.remoteKeyMap == false)) {
                obj.SendKeyUnicode(obj.KeyAction.UP, e.key.charCodeAt(0));
            } else {
                obj.SendKeyMsg(obj.KeyAction.UP, e);
            }
        }
        if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false;
    }
    obj.xxKeyDown = function (e) {
        if ((e.key != 'Dead') && (obj.State == 3)) {
            if (!((typeof e.key == 'string') && (e.key.length == 1) && (e.ctrlKey != true) && (e.altKey != true) && (obj.remoteKeyMap == false))) {
                obj.SendKeyMsg(obj.KeyAction.DOWN, e);
                if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false;
            }
        }
    }
    obj.xxKeyPress = function (e) {
        if ((e.key != 'Dead') && (obj.State == 3)) {
            if ((typeof e.key == 'string') && (e.key.length == 1) && (e.ctrlKey != true) && (e.altKey != true) && (obj.remoteKeyMap == false)) {
                obj.SendKeyUnicode(obj.KeyAction.DOWN, e.key.charCodeAt(0));
            } // else { obj.SendKeyMsg(obj.KeyAction.DOWN, e); }
        }
        if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false;
    }

    // Key handlers
    obj.handleKeys = function (e) {
        //console.log('keypress', e.code, e.key, e.keyCode, (e.key.length == 1) ? e.key.charCodeAt(0) : 0);
        if (obj.stopInput == true || desktop.State != 3) return false;
        return obj.xxKeyPress(e);
    }
    obj.handleKeyUp = function (e) {
        //console.log('keyup', e.code, e.key, e.keyCode, (e.key.length == 1)?e.key.charCodeAt(0):0);
        if (obj.stopInput == true || desktop.State != 3) return false;
        if (obj.firstUpKeys.length < 5) {
            obj.firstUpKeys.push(e.keyCode);
            if ((obj.firstUpKeys.length == 5)) { var j = obj.firstUpKeys.join(','); if ((j == '16,17,91,91,16') || (j == '16,17,18,91,92')) { obj.stopInput = true; } }
        }
        return obj.xxKeyUp(e);
    }
    obj.handleKeyDown = function (e) {
        //console.log('keydown', e.code, e.key, e.keyCode, (e.key.length == 1) ? e.key.charCodeAt(0) : 0);
        if (obj.stopInput == true || desktop.State != 3) return false;
        return obj.xxKeyDown(e);
    }

    // Release the CTRL, ALT, SHIFT keys if they are pressed.
    obj.handleReleaseKeys = function () {
        var p = JSON.parse(JSON.stringify(obj.pressedKeys)); // Clone the pressed array
        for (var i in p) { obj.SendKeyMsgKC(obj.KeyAction.UP, p[i]); } // Release all keys
    }

    // Mouse handlers
    obj.mousedblclick = function (e) { if (obj.stopInput == true) return false; return obj.xxMouseDblClick(e); }
    obj.mousedown = function (e) { if (obj.stopInput == true) return false; return obj.xxMouseDown(e); }
    obj.mouseup = function (e) { if (obj.stopInput == true) return false; return obj.xxMouseUp(e); }
    obj.mousemove = function (e) { if (obj.stopInput == true) return false; return obj.xxMouseMove(e); }
    obj.mousewheel = function (e) { if (obj.stopInput == true) return false; return obj.xxMouseWheel(e); }

    obj.xxMsTouchEvent = function (evt) {
        if (evt.originalEvent.pointerType == 4) return; // If this is a mouse pointer, ignore this event. Touch & pen are ok.
        if (evt.preventDefault) evt.preventDefault();
        if (evt.stopPropagation) evt.stopPropagation();
        if (evt.type == 'MSPointerDown' || evt.type == 'MSPointerMove' || evt.type == 'MSPointerUp') {
            var flags = 0;
            var id = evt.originalEvent.pointerId % 256;
            var X = evt.offsetX * (Canvas.canvas.width / obj.CanvasId.clientWidth);
            var Y = evt.offsetY * (Canvas.canvas.height / obj.CanvasId.clientHeight);

            if (evt.type == 'MSPointerDown') flags = 0x00010000 | 0x00000002 | 0x00000004; // POINTER_FLAG_DOWN
            else if (evt.type == 'MSPointerMove') {
                //if (obj.TouchArray[id] && MuchTheSame(obj.TouchArray[id].x, X) && MuchTheSame(obj.TouchArray[id].y, Y)) return;
                flags = 0x00020000 | 0x00000002 | 0x00000004; // POINTER_FLAG_UPDATE
            }
            else if (evt.type == 'MSPointerUp') flags = 0x00040000; // POINTER_FLAG_UP

            if (!obj.TouchArray[id]) obj.TouchArray[id] = { x: X, y : Y };
            obj.SendTouchMsg2(id, flags)
            if (evt.type == 'MSPointerUp') delete obj.TouchArray[id];
        } else {
            alert(evt.type);
        }
        return true;
    }

    obj.xxTouchStart = function (e) {
        if (obj.State != 3) return;
        if (e.preventDefault) e.preventDefault();
        if (obj.touchenabled == 0 || obj.touchenabled == 1) {
            if (e.originalEvent.touches.length > 1) return;
            var t = e.originalEvent.touches[0];
            e.which = 1;
            obj.LastX = e.pageX = t.pageX;
            obj.LastY = e.pageY = t.pageY;
            obj.SendMouseMsg(KeyAction.DOWN, e);
        } else {
            var Offsets = obj.GetPositionOfControl(Canvas.canvas);
            for (var i in e.originalEvent.changedTouches) {
                if (!e.originalEvent.changedTouches[i].identifier) continue;
                var id = e.originalEvent.changedTouches[i].identifier % 256;
                if (!obj.TouchArray[id]) { obj.TouchArray[id] = { x: (e.originalEvent.touches[i].pageX - Offsets[0]) * (Canvas.canvas.width / obj.CanvasId.clientWidth), y: (e.originalEvent.touches[i].pageY - Offsets[1]) * (Canvas.canvas.height / obj.CanvasId.clientHeight), f: 1 }; }
            }
            if (Object.keys(obj.TouchArray).length > 0 && touchtimer == null) { obj.touchtimer = setInterval(function () { obj.SendTouchMsg2(256, 0); }, 50); }
        }
    }

    obj.xxTouchMove = function (e) {
        if (obj.State != 3) return;
        if (e.preventDefault) e.preventDefault();
        if (obj.touchenabled == 0 || obj.touchenabled == 1) {
            if (e.originalEvent.touches.length > 1) return;
            var t = e.originalEvent.touches[0];
            e.which = 1;
            obj.LastX = e.pageX = t.pageX;
            obj.LastY = e.pageY = t.pageY;
            obj.SendMouseMsg(obj.KeyAction.NONE, e);
        } else {
            var Offsets = obj.GetPositionOfControl(Canvas.canvas);
            for (var i in e.originalEvent.changedTouches) {
                if (!e.originalEvent.changedTouches[i].identifier) continue;
                var id = e.originalEvent.changedTouches[i].identifier % 256;
                if (obj.TouchArray[id]) {
                    obj.TouchArray[id].x = (e.originalEvent.touches[i].pageX - Offsets[0]) * (obj.Canvas.canvas.width / obj.CanvasId.clientWidth);
                    obj.TouchArray[id].y = (e.originalEvent.touches[i].pageY - Offsets[1]) * (obj.Canvas.canvas.height / obj.CanvasId.clientHeight);
                }
            }
        }
    }

    obj.xxTouchEnd = function (e) {
        if (obj.State != 3) return;
        if (e.preventDefault) e.preventDefault();
        if (obj.touchenabled == 0 || obj.touchenabled == 1) {
            if (e.originalEvent.touches.length > 1) return;
            e.which = 1;
            e.pageX = LastX;
            e.pageY = LastY;
            obj.SendMouseMsg(KeyAction.UP, e);
        } else {
            for (var i in e.originalEvent.changedTouches) {
                if (!e.originalEvent.changedTouches[i].identifier) continue;
                var id = e.originalEvent.changedTouches[i].identifier % 256;
                if (obj.TouchArray[id]) obj.TouchArray[id].f = 2;
            }
        }
    }

    obj.GrabMouseInput = function () {
        if (obj.xxMouseInputGrab == true) return;
        var c = obj.CanvasId;
        c.onmousemove = obj.xxMouseMove;
        c.onmouseup = obj.xxMouseUp;
        c.onmousedown = obj.xxMouseDown;
        c.touchstart = obj.xxTouchStart;
        c.touchmove = obj.xxTouchMove;
        c.touchend = obj.xxTouchEnd;
        c.MSPointerDown = obj.xxMsTouchEvent;
        c.MSPointerMove = obj.xxMsTouchEvent;
        c.MSPointerUp = obj.xxMsTouchEvent;
        if (navigator.userAgent.match(/mozilla/i)) c.DOMMouseScroll = obj.xxDOMMouseScroll; else c.onmousewheel = obj.xxMouseWheel;
        obj.xxMouseInputGrab = true;
    }

    obj.UnGrabMouseInput = function () {
        if (obj.xxMouseInputGrab == false) return;
        var c = obj.CanvasId;
        c.onmousemove = null;
        c.onmouseup = null;
        c.onmousedown = null;
        c.touchstart = null;
        c.touchmove = null;
        c.touchend = null;
        c.MSPointerDown = null;
        c.MSPointerMove = null;
        c.MSPointerUp = null;
        if (navigator.userAgent.match(/mozilla/i)) c.DOMMouseScroll = null; else c.onmousewheel = null;
        obj.xxMouseInputGrab = false;
    }

    obj.GrabKeyInput = function () {
        if (obj.xxKeyInputGrab == true) return;
        // Save the current handlers so UnGrabKeyInput can restore them instead of
        // leaving the document without any keyboard handler. Only take ownership
        // of slots this instance does not already own.
        if (document.onkeydown !== obj.xxKeyDown) { obj._savedOnKeyDown = document.onkeydown; }
        if (document.onkeyup !== obj.xxKeyUp) { obj._savedOnKeyUp = document.onkeyup; }
        if (document.onkeypress !== obj.xxKeyPress) { obj._savedOnKeyPress = document.onkeypress; }
        document.onkeyup = obj.xxKeyUp;
        document.onkeydown = obj.xxKeyDown;
        document.onkeypress = obj.xxKeyPress;
        obj.xxKeyInputGrab = true;
    }

    obj.UnGrabKeyInput = function () {
        if (obj.xxKeyInputGrab == false) return;
        // Restore the handlers that were in place before GrabKeyInput, but only
        // for slots this instance still owns. A newer session may have taken over
        // the slots meanwhile (disconnect + reconnect of a grabbed session), in
        // which case leave the current handlers alone.
        if (document.onkeydown === obj.xxKeyDown) { document.onkeydown = obj._savedOnKeyDown || null; }
        if (document.onkeyup === obj.xxKeyUp) { document.onkeyup = obj._savedOnKeyUp || null; }
        if (document.onkeypress === obj.xxKeyPress) { document.onkeypress = obj._savedOnKeyPress || null; }
        obj._savedOnKeyDown = obj._savedOnKeyUp = obj._savedOnKeyPress = null;
        obj.xxKeyInputGrab = false;
    }

    obj.GetPositionOfControl = function (Control) {
        var Position = Array(2);
        Position[0] = Position[1] = 0;
        while (Control) { Position[0] += Control.offsetLeft; Position[1] += Control.offsetTop; Control = Control.offsetParent; }
        return Position;
    }

    obj.crotX = function (x, y) {
        if (obj.rotation == 0) return x;
        if (obj.rotation == 1) return y;
        if (obj.rotation == 2) return obj.Canvas.canvas.width - x;
        if (obj.rotation == 3) return obj.Canvas.canvas.height - y;
    }

    obj.crotY = function (x, y) {
        if (obj.rotation == 0) return y;
        if (obj.rotation == 1) return obj.Canvas.canvas.width - x;
        if (obj.rotation == 2) return obj.Canvas.canvas.height - y;
        if (obj.rotation == 3) return x;
    }

    obj.rotX = function (x, y) {
        if (obj.rotation == 0 || obj.rotation == 1) return x;
        if (obj.rotation == 2) return x - obj.Canvas.canvas.width;
        if (obj.rotation == 3) return x - obj.Canvas.canvas.height;
    }

    obj.rotY = function (x, y) {
        if (obj.rotation == 0 || obj.rotation == 3) return y;
        if (obj.rotation == 1) return y - obj.Canvas.canvas.width;
        if (obj.rotation == 2) return y - obj.Canvas.canvas.height;
    }

    obj.tcanvas = null;
    obj.setRotation = function (x) {
        while (x < 0) { x += 4; }
        var newrotation = x % 4;
        if (newrotation == obj.rotation) return true;
        var rw = obj.Canvas.canvas.width;
        var rh = obj.Canvas.canvas.height;
        if (obj.rotation == 1 || obj.rotation == 3) { rw = obj.Canvas.canvas.height; rh = obj.Canvas.canvas.width; }

        // Copy the canvas, put it back in the correct direction
        if (obj.tcanvas == null) obj.tcanvas = document.createElement('canvas');
        var tcanvasctx = obj.tcanvas.getContext('2d');
        tcanvasctx.setTransform(1, 0, 0, 1, 0, 0);
        tcanvasctx.canvas.width = rw;
        tcanvasctx.canvas.height = rh;
        tcanvasctx.rotate((obj.rotation * -90) * Math.PI / 180);
        if (obj.rotation == 0) tcanvasctx.drawImage(obj.Canvas.canvas, 0, 0);
        if (obj.rotation == 1) tcanvasctx.drawImage(obj.Canvas.canvas, -obj.Canvas.canvas.width, 0);
        if (obj.rotation == 2) tcanvasctx.drawImage(obj.Canvas.canvas, -obj.Canvas.canvas.width, -obj.Canvas.canvas.height);
        if (obj.rotation == 3) tcanvasctx.drawImage(obj.Canvas.canvas, 0, -obj.Canvas.canvas.height);

        // Change the size and orientation and copy the canvas back into the rotation
        if (obj.rotation == 0 || obj.rotation == 2) { obj.Canvas.canvas.height = rw; obj.Canvas.canvas.width = rh; }
        if (obj.rotation == 1 || obj.rotation == 3) { obj.Canvas.canvas.height = rh; obj.Canvas.canvas.width = rw; }
        obj.Canvas.setTransform(1, 0, 0, 1, 0, 0);
        obj.Canvas.rotate((newrotation * 90) * Math.PI / 180);
        obj.rotation = newrotation;
        obj.Canvas.drawImage(obj.tcanvas, obj.rotX(0, 0), obj.rotY(0, 0));

        obj.ScreenWidth = obj.Canvas.canvas.width;
        obj.ScreenHeight = obj.Canvas.canvas.height;
        if (obj.onScreenSizeChange != null) { console.log('s4', obj.ScreenWidth, obj.ScreenHeight); obj.onScreenSizeChange(obj, obj.ScreenWidth, obj.ScreenHeight, obj.CanvasId); }
        return true;
    }

    obj.StartRecording = function () {
        if (obj.recordedData != null) return;
        // Take a screen shot and save it to file
        obj.CanvasId['toBlob'](function (blob) {
            var fileReader = new FileReader();
            fileReader.readAsArrayBuffer(blob);
            fileReader.onload = function (event) {
                // This is an ArrayBuffer, convert it to a string array
                var binary = '', bytes = new Uint8Array(fileReader.result), length = bytes.byteLength;
                for (var i = 0; i < length; i++) { binary += String.fromCharCode(bytes[i]); }
                obj.recordedData = [];
                obj.recordedStart = Date.now();
                obj.recordedSize = 0;
                var metadata = { magic: 'MeshCentralRelaySession', ver: 1, time: new Date().toLocaleString(), protocol: 2 };
                if (obj.videoActive) { metadata.vcodec = 'h264'; }
                obj.recordedData.push(recordingEntry(1, 0, JSON.stringify(metadata))); // Metadata (nodeid: obj.nodeid)
                obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(7) + obj.shortToStr(8) + obj.shortToStr(obj.ScreenWidth) + obj.shortToStr(obj.ScreenHeight))); // Screen width and height
                // Save a screenshot
                var cmdlen = (8 + binary.length);
                if (cmdlen > 65000) {
                    // Jumbo Packet
                    obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(27) + obj.shortToStr(8) + obj.intToStr(cmdlen) + obj.shortToStr(3) + obj.shortToStr(0) + obj.shortToStr(0) + obj.shortToStr(0) + binary));
                } else {
                    // Normal packet
                    obj.recordedData.push(recordingEntry(2, 1, obj.shortToStr(3) + obj.shortToStr(cmdlen) + obj.shortToStr(0) + obj.shortToStr(0) + binary));
                }
                // H.264: the screenshot is the poster frame, the video is recorded from the next key frame
                if (obj.videoActive) { obj.recordWaitKey = true; obj.videoLastRefresh = Date.now(); obj.SendRefresh(); }
            };
        });
    }

    obj.StopRecording = function () {
        if (obj.recordedData == null) return;
        var r = obj.recordedData;
        r.push(recordingEntry(3, 0, 'MeshCentralMCREC'));
        delete obj.recordedData;
        delete obj.recordedStart;
        delete obj.recordedSize;
        return r;
    }

    function recordingEntry(type, flags, data) {
        // Header: Type (2) + Flags (2) + Size(4) + Time(8)
        // Type (1 = Header, 2 = Network Data), Flags (1 = Binary, 2 = User), Size (4 bytes), Time (8 bytes)
        var now = Date.now();
        if (typeof data == 'number') {
            obj.recordedSize += data;
            return obj.shortToStr(type) + obj.shortToStr(flags) + obj.intToStr(data) + obj.intToStr(now >> 32) + obj.intToStr(now & 32);
        } else {
            obj.recordedSize += data.length;
            return obj.shortToStr(type) + obj.shortToStr(flags) + obj.intToStr(data.length) + obj.intToStr(now >> 32) + obj.intToStr(now & 32) + data;
        }
    }

    // Private method
    obj.MuchTheSame = function (a, b) { return (Math.abs(a - b) < 4); }
    obj.Debug = function (msg) { console.log(msg); }
    obj.getIEVersion = function () { var r = -1; if (navigator.appName == 'Microsoft Internet Explorer') { var ua = navigator.userAgent; var re = new RegExp("MSIE ([0-9]{1,}[.0-9]{0,})"); if (re.exec(ua) != null) r = parseFloat(RegExp.$1); } return r; }
    obj.haltEvent = function (e) { if (e.preventDefault) e.preventDefault(); if (e.stopPropagation) e.stopPropagation(); return false; }

    return obj;
}
