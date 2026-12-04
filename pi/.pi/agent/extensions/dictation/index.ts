import { spawn } from 'node:child_process';
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { maxSeconds, Phrases, wav } from './audio.ts';
import { backends, type Backend } from './providers.ts';
import { liveDetector } from './vad.ts';
import { fileReferences } from './references.ts';
import { recorderFor } from './recorder.ts';
import { numberedListFormatter } from './lists.ts';

const help = '/dictation review | live | model | cancel';
const clean = (text: string) => text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, '').trim();

export default function dictation(pi: ExtensionAPI) {
    let mode: 'review' | 'live' = 'review';
    let preferred: string | undefined;
    let active: AbortController | undefined;
    let stop: (() => void) | undefined;

    async function choose(ctx: ExtensionContext, manual: boolean, signal: AbortSignal): Promise<Backend | undefined> {
        const all = backends(ctx);
        if (!all.length) throw new Error('No supported dictation backend. Configure Codex sign-in, an OpenAI API key, or Google Vertex with an audio-capable Flash model.');
        if (!manual) {
            const match = preferred ? all.find(b => b.label === preferred) : all.find(b => b.provider === ctx.model?.provider);
            if (match) return match;
        }
        // Never silently fall back to a different provider/billing account.
        const label = await ctx.ui.select('Send dictation audio to:', all.map(b => b.label), { signal });
        if (label && !signal.aborted) preferred = label;
        return all.find(b => b.label === label);
    }

    async function record(ctx: ExtensionContext, backend: Backend, control: AbortController, isSpeech?: (frame: Buffer) => boolean) {
        const { signal } = control;
        const live = mode === 'live';
        const references = fileReferences(ctx.cwd);
        const format = numberedListFormatter();
        const recorder = recorderFor(process.platform);
        const mic = spawn(recorder.command, recorder.args, {
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let stopping = false;
        let receivedAudio = false;
        let diagnostic = '';
        mic.stderr.on('data', data => { diagnostic = (diagnostic + data).slice(-500); });
        const kill = () => { mic.kill('SIGKILL'); };
        signal.addEventListener('abort', kill, { once: true });
        stop = () => {
            stopping = true;
            stop = undefined;
            ctx.ui.setStatus('dictation', 'Finishing dictation… Esc to cancel');
            mic.kill('SIGINT');
        };
        const deadline = setTimeout(() => stop?.(), maxSeconds * 1000);
        let queue = Promise.resolve();
        let failure: unknown;
        let transcript = '';
        const phrases = new Phrases(pcm => {
            queue = queue.then(async () => {
                if (signal.aborted || failure) return;
                const request = AbortSignal.any([signal, AbortSignal.timeout(90_000)]);
                const text = clean(await backend.transcribe(wav(pcm), request));
                if (signal.aborted || !text) return;
                const resolved = await references(text);
                if (signal.aborted) return;
                transcript = format(resolved);
                if (live) ctx.ui.pasteToEditor(transcript);
            }).catch(err => { failure = err; kill(); });
        }, isSpeech);
        try {
            ctx.ui.setStatus('dictation', `● ${mode} · ${backend.label} · Alt+Space to stop · Esc to cancel`);
            await new Promise<void>((resolve, reject) => {
                mic.on('error', err => reject(new Error(`Cannot record: ${err.message}. ${recorder.installHint}`)));
                mic.stdout.on('data', data => {
                    if (signal.aborted || failure) return;
                    receivedAudio ||= data.length > 0;
                    try { phrases.push(data); } catch (err) { failure = err; kill(); }
                });
                mic.on('close', (code, sig) => {
                    if (failure) reject(failure);
                    else if (stopping && (code === 0 || sig === 'SIGINT' || recorder.interrupted(code, receivedAudio, diagnostic))) resolve();
                    else reject(new Error(`${recorder.command} stopped (${sig ?? code}). ${recorder.inputHint} ${clean(diagnostic)}`));
                });
            });
            phrases.finish();
            await queue;
            if (failure) throw failure;
            if (signal.aborted) return;
            if (!transcript) ctx.ui.notify('No speech detected. Nothing inserted.', 'info');
            else if (!live) ctx.ui.pasteToEditor(transcript);
        } finally {
            clearTimeout(deadline);
            signal.removeEventListener('abort', kill);
            kill();
        }
    }

    async function start(ctx: ExtensionContext, modelOnly = false) {
        if (ctx.mode !== 'tui') return ctx.ui.notify('Dictation needs an interactive Pi terminal.', 'warning');
        if (active) return;
        const control = new AbortController();
        active = control;
        try {
            const backend = await choose(ctx, modelOnly, control.signal);
            if (!backend || modelOnly || control.signal.aborted) return;
            // Only intercept a standalone Escape (legacy, CSI-u press, or xterm
            // modifyOtherKeys), never an Alt key or arrow with an Escape prefix.
            const unsubscribe = ctx.ui.onTerminalInput(data => {
                if (!/^(?:\x1b|\x1b\[27(?:;1(?::1)?)?u|\x1b\[27;1;27~)$/.test(data)) return;
                control.abort();
                return { consume: true };
            });
            control.signal.addEventListener('abort', unsubscribe, { once: true });
            const detector = mode === 'live' ? await liveDetector() : undefined;
            try {
                if (!control.signal.aborted) await record(ctx, backend, control, detector?.isSpeech);
            } finally {
                detector?.destroy();
            }
        } catch (err) {
            if (!control.signal.aborted) ctx.ui.notify(err instanceof Error ? err.message : String(err), 'error');
        } finally {
            control.abort();
            if (active === control) {
                active = undefined;
                stop = undefined;
                ctx.ui.setStatus('dictation', undefined);
            }
        }
    }

    pi.registerShortcut('alt+space', {
        description: 'Start/stop dictation into the prompt',
        handler: async ctx => {
            if (stop) stop();
            else if (active) active.abort();
            else await start(ctx);
        },
    });
    pi.registerCommand('dictation', {
        description: help,
        handler: async (args, ctx) => {
            const arg = args.trim();
            if (arg === 'cancel') { active?.abort(); return; }
            if (active) return ctx.ui.notify('Stop or cancel dictation first.', 'warning');
            if (arg === 'model') await start(ctx, true);
            else if (arg === 'review' || arg === 'live') {
                mode = arg;
                ctx.ui.notify(`Dictation: ${mode}. Press Alt+Space to record.`, 'info');
            } else ctx.ui.notify(help, 'info');
        },
    });
    // Never insert a late result into the next prompt or a replacement session.
    pi.on('input', event => { if (event.source === 'interactive') active?.abort(); });
    pi.on('session_shutdown', (_event, ctx) => {
        active?.abort(); active = undefined; stop = undefined;
        ctx.ui.setStatus('dictation', undefined);
    });
}
