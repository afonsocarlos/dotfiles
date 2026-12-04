import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import dictation from '../index.ts';
import { Phrases, wav } from '../audio.ts';
import { backends } from '../providers.ts';
import { liveDetector } from '../vad.ts';
import { recorderFor } from '../recorder.ts';

const codex = { provider: 'openai-codex', baseUrl: 'https://chatgpt.com/backend-api' };
const openai = { provider: 'openai', baseUrl: 'https://api.openai.com/v1' };
const vertex = { provider: 'google-vertex', api: 'google-vertex', id: 'gemini-3.1-flash-lite' };
const key = `a.${Buffer.from(JSON.stringify({ 'https://api.openai.com/auth': { chatgpt_account_id: 'test' } })).toString('base64url')}.b`;
const registry = {
	getAvailable: () => [vertex, codex, openai, { ...vertex, id: 'unknown-chat-model' }],
	isUsingOAuth: m => m.provider === 'openai-codex',
	getProviderAuth: async p => ({ auth: { apiKey: p === 'openai' ? 'test-api-key' : key } }),
};

// Synthetic voiced harmonics with changing pitch and syllable energy, no mic needed.
function voiced(ms) {
	const pcm = Buffer.alloc(ms * 32);
	let phase = 0;
	for (let i = 0; i < pcm.length; i += 2) {
		const t = i / 32000;
		phase += (130 + 20 * Math.sin(2 * Math.PI * t * 3)) * 2 * Math.PI / 16000;
		pcm.writeInt16LE((Math.sin(phase) + Math.sin(3 * phase) + Math.sin(6 * phase)) * (2800 + 1200 * Math.sin(2 * Math.PI * t * 4)), i);
	}
	return pcm;
}

test('live ignores sustained headset noise, groups brief pauses and resumes after silence', async t => {
	const detector = await liveDetector();
	t.after(() => detector.destroy());
	const clips = [];
	const p = new Phrases(pcm => clips.push(pcm), detector.isSpeech);
	const noise = Buffer.alloc(32000 * 30);
	let seed = 1;
	for (let i = 0; i < noise.length; i += 2) {
		seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
		noise.writeInt16LE(Math.round((seed / 2 ** 32 - 0.5) * 500), i);
	}
	p.push(noise);
	assert.equal(clips.length, 0);
	p.push(voiced(800)); p.push(noise.subarray(0, 16000)); p.push(voiced(700));
	assert.equal(clips.length, 0, 'a half-second hesitation should stay in context');
	p.push(noise);
	assert.equal(clips.length, 1);
	assert.ok(clips[0].length < 4 * 32000, 'exclude long idle lead-in');
	p.push(voiced(650)); p.finish();
	assert.equal(clips.length, 2);
});

test('single-clip review preserves split samples and final tail; digital silence emits nothing', () => {
	const speech = Buffer.alloc(32108, 33), silence = Buffer.alloc(32000);
	const input = Buffer.concat([speech, silence, speech]);
	const chunks = [];
	const p = new Phrases(pcm => chunks.push(pcm));
	for (let i = 0; i < input.length; i += 311) p.push(input.subarray(i, i + 311));
	assert.equal(chunks.length, 0);
	p.finish();
	assert.equal(chunks.length, 1);
	assert.deepEqual(Buffer.concat(chunks), input);
	const file = wav(input);
	assert.equal(file.readUInt32LE(24), 16000);
	assert.equal(file.readUInt32LE(40), input.length);
	assert.deepEqual(file.subarray(44), input);
	const quiet = new Phrases(() => assert.fail('silent clip'));
	quiet.push(silence); quiet.finish();
});

test('routes Codex OAuth vs API billing, filters unsupported models and isolates Vertex context', async t => {
	const calls = [];
	t.mock.method(globalThis, 'fetch', async (url, req) => {
		calls.push([url, req.headers.get('ChatGPT-Account-ID'), req.body.get('model')]);
		assert.equal(req.body.get('file').type, 'audio/wav');
		return Response.json({ text: 'Hello' });
	});
	const modelRegistry = { ...registry, complete: async (model, context, opts) => {
		assert.equal(model, vertex); assert.equal(context.messages.length, 1);
		assert.equal(context.tools, undefined);
		const [instruction, part] = opts.onPayload({}).contents[0].parts;
		assert.match(instruction.text, /Transcribe/);
		assert.deepEqual(part.inlineData, { mimeType: 'audio/wav', data: 'AQ==' });
		return { stopReason: 'stop', content: [{ type: 'text', text: 'Hello' }] };
	} };
	const choices = backends({ modelRegistry });
	assert.equal(choices.length, 3);
	for (const b of choices) assert.equal(await b.transcribe(Buffer.from([1]), new AbortController().signal), 'Hello');
	assert.deepEqual(calls, [
		['https://chatgpt.com/backend-api/transcribe', 'test', null],
		['https://api.openai.com/v1/audio/transcriptions', null, 'gpt-4o-mini-transcribe'],
	]);
	const unusable = { ...registry, getAvailable: () => [openai, { ...codex, baseUrl: 'https://proxy.example' }], isUsingOAuth: () => true };
	assert.deepEqual(backends({ modelRegistry: unusable }), []);
});

async function waitFor(predicate) {
	for (let i = 0; i < 200; i++) { if (predicate()) return; await delay(10); }
	assert.fail('timed out waiting for recorder');
}

test('macOS captures only default AVFoundation audio as mono s16le at 16 kHz', () => {
	const mac = recorderFor('darwin');
	assert.equal(mac.command, 'ffmpeg');
	assert.match(mac.args.join(' '), /-f avfoundation -i :default -ac 1 -ar 16000 -c:a pcm_s16le -f s16le .*pipe:1$/);
	assert.equal(mac.interrupted(255, false, 'device failed'), false);
	assert.equal(mac.interrupted(1, true, ''), false);
	assert.throws(() => recorderFor('win32'), /not supported/);
});

for (const platform of ['linux', 'darwin']) for (const scenario of ['review', 'cancel', 'escape', 'escape-pending', 'escape-live', 'live', 'shutdown', 'error']) {
	test(`shortcut workflow: ${platform} ${scenario}`, async t => {
		const dir = mkdtempSync(join(tmpdir(), 'pi-test-mic-'));
		const path = process.env.PATH;
		const host = Object.getOwnPropertyDescriptor(process, 'platform');
		Object.defineProperty(process, 'platform', { ...host, value: platform });
		process.env.PATH = dir; // Never fall back to a real microphone during a test.
		t.after(() => {
			Object.defineProperty(process, 'platform', host);
			process.env.PATH = path;
			rmSync(dir, { recursive: true, force: true });
		});
		const ready = join(dir, 'ready');
		const fixture = join(dir, 'speech.pcm');
		writeFileSync(fixture, Buffer.concat([voiced(800), Buffer.alloc(64000), voiced(600)]));
		const interruptedExit = platform === 'darwin' ? 255 : 1;
		writeFileSync(join(dir, platform === 'darwin' ? 'ffmpeg' : 'pw-record'), `#!${process.execPath}\nprocess.on('SIGINT', () => process.exit(${interruptedExit}));\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(fixture)}), () => require('node:fs').writeFileSync(${JSON.stringify(ready)}, ''));\nsetInterval(() => {}, 1000);\n`, { mode: 0o700 });
		let calls = 0;
		let finishRequest, pendingSignal;
		t.mock.method(globalThis, 'fetch', async (_, req) => {
			calls++;
			if (scenario === 'escape-pending') {
				pendingSignal = req.signal;
				await new Promise(resolve => { finishRequest = resolve; });
			}
			return scenario === 'error' ? new Response('', { status: 403 }) : Response.json({ text: calls === 1 ? 'Number one, read speech dot pcm.' : 'Two, keep talking.' });
		});
		let toggle, command, input;
		const hooks = {}, inserts = [], errors = [], statuses = [];
		dictation({ registerShortcut: (k, opts) => { assert.equal(k, 'alt+space'); toggle = opts.handler; },
			registerCommand: (_, opts) => command = opts.handler, on: (name, cb) => hooks[name] = cb });
		const ctx = { mode: 'tui', cwd: dir, model: codex, modelRegistry: registry, ui: {
			setStatus: (_, status) => statuses.push(status), notify: (msg, level) => { if (level === 'error') errors.push(msg); },
			onTerminalInput: fn => { input = fn; return () => { input = undefined; }; },
			pasteToEditor: text => inserts.push(text),
			editor: () => assert.fail('dictation must not open a confirmation dialog'),
		} };
		const live = scenario === 'live' || scenario === 'escape-live';
		if (live) await command('live', ctx);
		const done = toggle(ctx);
		t.after(() => hooks.session_shutdown({}, ctx));
		await waitFor(() => existsSync(ready));
		assert.equal(input('\x1b[A'), undefined, 'arrow keys should pass through');
		if (live) await waitFor(() => inserts.length > 0);
		else assert.equal(calls, 0, 'review must not upload until stopped');
		if (scenario === 'shutdown') hooks.session_shutdown({}, ctx);
		else if (scenario === 'cancel') await command('cancel', ctx);
		else if (scenario === 'escape' || scenario === 'escape-live') assert.deepEqual(input('\x1b'), { consume: true });
		else {
			await toggle(ctx);
			if (scenario === 'escape-pending') {
				await waitFor(() => finishRequest);
				assert.deepEqual(input('\x1b[27u'), { consume: true });
				assert.ok(pendingSignal.aborted);
				finishRequest(); // Even a late provider response is discarded.
			}
		}
		await done;
		assert.equal(input, undefined, 'Escape must revert to normal after dictation');
		assert.deepEqual(inserts, scenario === 'review' || scenario === 'escape-live' ? ['1. read @speech.pcm.'] : scenario === 'live' ? ['1. read @speech.pcm.', '\n2. keep talking.'] : []);
		assert.equal(statuses.at(-1), undefined);
		if (scenario === 'error') assert.match(errors[0], /HTTP 403/);
		else assert.deepEqual(errors, []);
	});
}
