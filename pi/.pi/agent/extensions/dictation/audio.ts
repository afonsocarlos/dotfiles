// All capture backends supply mono signed 16-bit little-endian PCM at 16 kHz.
const rate = 16_000;
const bytesPerSecond = rate * 2;
const liveFrame = bytesPerSecond / 50; // 20 ms
export const maxSeconds = 240;

export function wav(pcm: Buffer) {
    const h = Buffer.alloc(44);
    h.write('RIFF'); h.writeUInt32LE(36 + pcm.length, 4); h.write('WAVEfmt ', 8);
    h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
    h.writeUInt32LE(rate, 24); h.writeUInt32LE(bytesPerSecond, 28);
    h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36);
    h.writeUInt32LE(pcm.length, 40);
    return Buffer.concat([h, pcm]);
}

// Keep one continuous mic stream. Prefer pauses over cutting a live phrase mid-word.
export class Phrases {
    private tail = Buffer.alloc(0);
    private frames: Buffer[] = [];
    private quiet = 0;
    private audible = false;
    private bytes = 0;
    private voiced = 0;
    private preRoll: Buffer[] = [];
    private isSpeech?: (frame: Buffer) => boolean;
    private emit: (pcm: Buffer) => void;

    constructor(emit: (pcm: Buffer) => void, isSpeech?: (frame: Buffer) => boolean) {
        this.emit = emit;
        this.isSpeech = isSpeech;
    }

    push(chunk: Buffer) {
        this.bytes += chunk.length;
        if (this.bytes > (maxSeconds + 1) * bytesPerSecond) throw new Error('Recording exceeded its size limit.');
        const data = Buffer.concat([this.tail, chunk]);
        const frame = this.isSpeech ? liveFrame : bytesPerSecond / 10;
        let i = 0;
        for (; i + frame <= data.length; i += frame) this.add(data.subarray(i, i + frame));
        this.tail = data.subarray(i);
    }

    finish() {
        if (this.tail.length >= 2) {
            const tail = this.tail.subarray(0, this.tail.length & ~1);
            if (!this.isSpeech) this.add(tail);
            else if (this.audible) this.frames.push(tail);
        }
        this.flush();
    }

    private add(data: Buffer) {
        if (this.isSpeech) {
            const speech = this.isSpeech(data);
            if (!this.audible) {
                // Don't upload idle audio. Keep onset consonants while requiring 160 ms
                // of voice to open the gate (a click can briefly trigger WebRTC).
                this.preRoll.push(data);
                if (this.preRoll.length > 20) this.preRoll.shift();
                this.voiced = speech ? this.voiced + 1 : 0;
                if (this.voiced < 8) return;
                this.audible = true;
                this.frames = this.preRoll;
                this.preRoll = [];
            } else this.frames.push(data);
            this.quiet = speech ? 0 : this.quiet + 1;
            // Keep intra-sentence pauses. For longer phrases use the next short
            // breath as a boundary, rather than cutting a word at a fixed interval.
            const n = this.frames.length;
            if (this.quiet >= (n >= 500 ? 18 : 45) || n >= 1200) this.flush();
            return;
        }
        // Original review path: keep the entire recording for one request.
        let energy = 0;
        for (let i = 0; i < data.length; i += 2) energy += data.readInt16LE(i) ** 2;
        const rms = Math.sqrt(energy / (data.length / 2));
        this.frames.push(data);
        this.audible ||= rms > 32;
    }

    private flush() {
        if (this.audible) this.emit(Buffer.concat(this.frames));
        this.frames = [];
        this.audible = false;
        this.quiet = 0;
        this.voiced = 0;
    }
}
