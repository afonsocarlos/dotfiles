import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileReferences } from '../references.ts';

function fixture(t) {
	const home = mkdtempSync(join(tmpdir(), 'pi-dictation-ref-'));
	t.after(() => rmSync(home, { recursive: true, force: true }));
	const cwd = join(home, 'repo');
	const agent = join(home, '.pi/agent');
	for (const p of ['.pi/agent/settings.json', 'repo/src/My Notes.md', 'repo/pkg/main.ts', 'repo/src/main.ts', 'repo/README.md', 'repo/src/test_case.ts']) {
		mkdirSync(dirname(join(home, p)), { recursive: true });
		writeFileSync(join(home, p), 'not part of the transcript');
	}
	execFileSync('git', ['init', '-q', cwd]);
	return { cwd, home, resolve: fileReferences(cwd, home, agent) };
}

test('spoken home path, Pi settings shorthand and literal path preserve surrounding prose', async t => {
	const { resolve, cwd, home } = fixture(t);
	for (const spoken of ['tilde, slash .pi, slash agent, slash settings.json', 'my home directory slash dot Pi slash Agent slash settings dot JSON', 'the Pi settings.json file', 'Pi settings file', '~/.pi/agent/settings.json']) {
		assert.equal(await resolve(`Open ${spoken}, please.`), 'Open @~/.pi/agent/settings.json, please.');
	}
	assert.equal(await fileReferences(cwd, home, join(home, 'absent'))('Pi settings file'), 'Pi settings file');
	assert.equal(await resolve('Check README.md and src slash test underscore case dot ts.'), 'Check @README.md and @src/test_case.ts.');
});

test('native quote syntax, absolute and relative roots, unique named files', async t => {
	const { resolve, cwd } = fixture(t);
	assert.equal(await resolve('Open src slash My space Notes dot MD.'), 'Open @"src/My Notes.md".');
	assert.equal(await resolve('Open "src/My Notes.md".'), 'Open @"src/My Notes.md".');
	assert.equal(await resolve('Read dot slash README dot md.'), 'Read @./README.md.');
	assert.equal(await resolve(`Open ${cwd}/src/main.ts.`), 'Open @~/repo/src/main.ts.');
	assert.equal(await resolve('Open test_case.ts and the readme file.'), 'Open @src/test_case.ts and @README.md.');
});

test('no guessing for ambiguous, missing or ordinary speech; existing references stay intact', async t => {
	const { resolve } = fixture(t);
	for (const input of ['Open main dot ts.', 'Check src slash missing dot json.', 'Look in my home directory.',
		'The dot product, a slash and a space.', 'Open @README.md and @"src/My Notes.md".', 'See https://example.org/README.md or bob@example.org.']) {
		assert.equal(await resolve(input), input);
	}
});
