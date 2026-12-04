const words = 'one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen twenty'.split(' ');
// Only consider markers at phrase boundaries. A bare number needs a delimiter:
// “two, buy flour” can be an item; “two cups of flour” is item content.
const marker = new RegExp(
    `(^|(?<=[,;:.!?\\n])[ \\t]*)(?:(number)[ \\t]+)?(${words.join('|')}|[1-9]\\d?)\\b([,.):]|[ \\t]+[—–-])?(?=([ \\t]+|$))`, 'gim',
);

// One instance per recording. Emit only new text, never rewrite earlier Live
// inserts (the user may already have edited them). Review calls this just once.
export function numberedListFormatter() {
    let expected = 0;
    let started = false;
    return (text: string): string => {
        const matches = Array.from(text.matchAll(marker), m => ({
            start: m.index, end: m.index + m[0].length + m[5].length,
            n: Number(m[3]) || words.indexOf(m[3].toLowerCase()) + 1,
            explicit: Boolean(m[2]), delimiter: m[4],
        })).filter(m => m.explicit || m.delimiter);

        let result = started ? ' ' : '';
        let pos = 0;
        for (const [i, m] of matches.entries()) {
            const next = matches[i + 1];
            const body = text.slice(m.end, next?.start).trim();
            if (!body) continue; // “one, two, three” is counting, not a list.
            if (m.n === 1) {
                // A standalone “one” is ambiguous without a second item. An
                // explicit “number one,” is clear even in the first live clip.
                if (!(m.explicit && m.delimiter) && next?.n !== 2 && !/^1[.)]/.test(text.slice(m.start).trimStart())) continue;
            } else if (m.n !== expected) continue;

            result += text.slice(pos, m.start);
            if (result === ' ') result = ''; // Join the preceding live clip with a newline instead.
            if ((result || started) && !result.endsWith('\n')) result += '\n';
            result += `${m.n}. `;
            expected = m.n + 1;
            pos = m.end;
        }
        started = true;
        return result + text.slice(pos);
    };
}
