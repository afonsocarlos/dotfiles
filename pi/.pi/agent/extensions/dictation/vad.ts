// Load only in live mode: single-clip dictation doesn't need a detector.
export async function liveDetector() {
    const { default: build, VADMode, VADEvent } = await import('@ozymandiasthegreat/vad').catch(() => {
        throw new Error('Live dictation needs its speech detector. Run npm ci in the dictation extension directory.');
    });
    const Vad = await build();
    const vad = new Vad(VADMode.AGGRESSIVE, 16_000);
    const samples = new Int16Array(320); // WebRTC expects exactly 20 ms at 16 kHz.
    let noiseRms = 16;
    return {
        isSpeech(frame: Buffer) {
            let energy = 0;
            for (let i = 0; i < samples.length; i++) {
                samples[i] = frame.readInt16LE(2 * i);
                energy += samples[i] ** 2;
            }
            const rms = Math.sqrt(energy / samples.length);
            const result = vad.processFrame(samples);
            if (result === VADEvent.ERROR) throw new Error('Speech detector rejected an audio frame.');
            // VAD can linger on low-level hiss after a voiced passage. Compare
            // against this mic's recent non-speech level, not absolute volume alone.
            if (result === VADEvent.SILENCE) noiseRms += 0.06 * (rms - noiseRms);
            return result === VADEvent.VOICE && rms > Math.max(32, 1.6 * noiseRms);
        },
        destroy: () => vad.destroy(),
    };
}
