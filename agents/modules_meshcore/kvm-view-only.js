// The native KVM stream accepts input as well as display settings. Only pass
// one complete, fixed-size display command per binary transport message.
module.exports = function (kvm, data) {
    if (!Buffer.isBuffer(data) || data.length < 4 || data.readUInt16BE(2) != data.length) return;

    // Refresh is safe for a shared stream. Encoding, timing and pause affect
    // every viewer, so only let a sole viewer change them.
    var command = data.readUInt16BE(0);
    if (command != 6 && kvm.connectionCount != 1) return;
    switch (command) {
        case 5: // MNG_KVM_COMPRESSION: encoding, quality, optional scale and frame interval
            if (data.length != 6 && data.length != 8 && data.length != 10) return;
            if (data[4] < 1 || data[4] > 4 || data[5] < 1 || data[5] > 100) return;
            if (data.length >= 8) {
                var scale = data.readUInt16BE(6);
                if (scale < 64 || scale > 1024) return;
            }
            if (data.length == 10 && !validFrameInterval(data.readUInt16BE(8))) return;
            break;
        case 6: // MNG_KVM_REFRESH
            if (data.length != 4) return;
            break;
        case 8: // MNG_KVM_PAUSE
            if (data.length != 5 || data[4] > 1) return;
            break;
        case 13: // MNG_KVM_FRAME_RATE_TIMER
            if (data.length != 6 || !validFrameInterval(data.readUInt16BE(4))) return;
            break;
        default:
            return;
    }
    kvm.write(data);
};

function validFrameInterval(ms) { return ms >= 20 && ms <= 5000; }
