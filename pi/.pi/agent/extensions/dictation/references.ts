import { execFile } from 'node:child_process';
import { readdir, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

// Keep matching to path-shaped spans. In particular, don't normalize dots, commas,
// or the words “home directory” throughout the rest of the user's prompt.
const word = String.raw`[\p{L}\p{N}_-]+`;
const gap = String.raw`(?:[ \t]*,[ \t]*|[ \t]*)`;
const spoken = (s: string) => `${gap}\\b(?:${s})\\b${gap}`;
const dot = String.raw`(?:\.|${spoken('dot')})`;
const slash = String.raw`(?:/|${spoken('slash')})`;
const joiner = String.raw`(?:${dot}|${spoken('dash|hyphen|underscore|space')})`;
const component = `(?:${dot})?${word}(?:${joiner}${word})*`;
const homeWord = String.raw`(?:tilde|(?:(?:my|the) )?home directory)`;
const relativeRoot = String.raw`(?:\.\.|\.|dot dot|dot)`;
const path = `(?:(?:~|${homeWord}|${relativeRoot})${slash}|/|\\bslash\\b${gap})${component}(?:${slash}${component})*|${component}(?:${slash}${component})+|${dot}${word}|${word}(?:${joiner}${word})+`;
const piSettings = String.raw`(?:the )?(?:(?<scope>project|global|user) )?pi(?:['’]s)? settings(?:(?:${dot}| )json(?: file)?| file)\b`;
const namedFile = `(?:the )?(?<name>${word}) file\\b`;
const protectedText = String.raw`(?:\b[\w+.-]+://[^\s]+|@"[^"\n]*"|@[\S]+|\b[\w.+-]+@[\w.-]+)`;
// “Look at slash etc slash hosts”: the preposition isn't a directory name.
const beforeRoot = String.raw`\b(?:at|in|from|open|read|edit|check|path|file|reference|use)\b(?=,?\s+(?:slash|dot)\b)`;
const spans = new RegExp(`${protectedText}|${beforeRoot}|(?<![\\p{L}\\p{N}_.@~/\\-])(?=\\S)(?:(?<settings>${piSettings})|${namedFile}|(?<quoted>"[^"\\n]+[./][^"\\n]*")|(?<path>${path}))`, 'giu');

function normalize(span: string) {
    return span.replace(new RegExp(`^${homeWord}(?=[ ,/])`, 'i'), '~')
        .replace(/\bdot dot\b/gi, '..')
        .replace(new RegExp(spoken('slash|dot|dash|hyphen|underscore|space'), 'gi'), match => {
            const name = match.replace(/[ ,\t]/g, '').toLowerCase();
            return ({ slash: '/', dot: '.', dash: '-', hyphen: '-', underscore: '_', space: ' ' })[name]!;
        });
}

async function isFile(path: string) {
    try { return (await stat(path)).isFile(); } catch { return false; }
}

// Cache a bounded name-only index per recording, and only if a bare filename
// wasn't in cwd. Do not recursively search $HOME or pick a fuzzy “best” match.
async function projectNames(cwd: string) {
    try {
        const { stdout } = await promisify(execFile)('git', ['-c', 'core.fsmonitor=false', 'ls-files', '-co', '--exclude-standard', '-z'],
            { cwd, timeout: 1500, maxBuffer: 2 * 1024 * 1024 });
        return [...new Set(stdout.split('\0').filter(Boolean))];
    } catch { return []; }
}

export function fileReferences(cwd: string, home = homedir(), agent = process.env.PI_CODING_AGENT_DIR || join(home, '.pi/agent')) {
    let index: Promise<string[]> | undefined;
    const expand = (p: string) => p.startsWith('~/') ? join(home, p.slice(2)) : resolve(cwd, p);
    async function find(p: string, allowStem: boolean) {
        if (p.length > 4096) return undefined;
        if (await isFile(expand(p))) return p;
        // ASR freely capitalizes words and acronyms (e.g. “Agent/settings.JSON”).
        // Recover actual spelling only when each component has one match.
        const root = p.startsWith('~/') ? '~/' : isAbsolute(p) ? '/' : '';
        let actual = root;
        for (const part of p.slice(root.length).split('/')) {
            let next = part;
            const dir = actual === '~/' ? home : expand(actual);
            try { await stat(join(dir, part)); } catch {
                const entries = await readdir(dir).catch((): string[] => []);
                const matches = entries.filter(e => e.toLowerCase() === part.toLowerCase());
                if (matches.length !== 1) { actual = ''; break; }
                next = matches[0];
            }
            actual += (actual && !actual.endsWith('/') ? '/' : '') + next;
        }
        if (actual && await isFile(expand(actual))) return actual;
        if (p.includes('/')) return undefined;
        const names = await (index ??= projectNames(cwd));
        let hits = names.filter(name => basename(name).toLowerCase() === p.toLowerCase());
        if (!hits.length && allowStem) hits = names.filter(name => basename(name).replace(/\.[^.]+$/, '').toLowerCase() === p.toLowerCase());
        return hits.length === 1 && await isFile(expand(hits[0])) ? hits[0] : undefined;
    }
    return async (text: string) => {
        let output = '', cursor = 0;
        for (const m of text.matchAll(spans)) {
            if (!m.groups?.settings && !m.groups?.path && !m.groups?.quoted && !m.groups?.name) continue;
            const candidate = m.groups.settings ? (m.groups.scope?.toLowerCase() === 'project' ? '.pi/settings.json' : join(expand(agent), 'settings.json'))
                : m.groups.name ?? (m.groups.quoted ? m[0].slice(1, -1) : /\s/.test(m[0]) ? normalize(m[0]) : m[0]);
            let p = await find(candidate, !!m.groups.name);
            if (!p || /["\x00-\x1f\x7f]/.test(p)) continue;
            if (isAbsolute(p) && p.startsWith(home + '/')) p = '~' + p.slice(home.length);
            output += text.slice(cursor, m.index) + (/\s/.test(p) ? `@"${p}"` : `@${p}`);
            cursor = m.index + m[0].length;
        }
        return output + text.slice(cursor);
    };
}
