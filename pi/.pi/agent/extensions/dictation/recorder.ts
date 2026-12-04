// Both recorders stream headerless mono 16 kHz signed little-endian PCM to stdout.
export function recorderFor(platform: NodeJS.Platform) {
    switch (platform) {
        case 'linux':
            return {
                command: 'pw-record',
                args: ['--raw', '--rate', '16000', '--channels', '1', '--format', 's16', '-'],
                installHint: 'Install pw-record (pipewire-audio on Arch).',
                inputHint: "Check PipeWire's default input.",
                // pw-record 1.6 exits 1 instead of draining on SIGINT.
                interrupted: (code: number | null, audio: boolean, stderr: string) => code === 1 && audio && !stderr.trim(),
            };
        case 'darwin':
            return {
                command: 'ffmpeg',
                args: ['-nostdin', '-hide_banner', '-loglevel', 'error', '-nostats',
                    '-f', 'avfoundation', '-i', ':default', // no camera; use the system default microphone
                    '-ac', '1', '-ar', '16000', '-c:a', 'pcm_s16le', '-f', 's16le', '-flush_packets', '1', 'pipe:1'],
                installHint: 'Install FFmpeg with AVFoundation support (brew install ffmpeg) and ensure Pi can find it on PATH.',
                inputHint: 'Check the input in System Settings → Sound, and allow microphone access for your terminal in Privacy & Security → Microphone.',
                // FFmpeg convention for a handled SIGINT, not a device failure.
                interrupted: (code: number | null, audio: boolean, _stderr: string) => code === 255 && audio,
            };
        default:
            throw new Error(`Dictation recording is not supported on ${platform}. Use Linux or macOS.`);
    }
}
