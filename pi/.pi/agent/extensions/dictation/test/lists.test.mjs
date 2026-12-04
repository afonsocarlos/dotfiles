import assert from 'node:assert/strict';
import test from 'node:test';
import { numberedListFormatter } from '../lists.ts';

test('spoken numbers become Markdown markers, preserving item text and punctuation', () => {
    assert.equal(numberedListFormatter()('number one, first item in the list, two, second item in the list, three, third and last item in the list'),
        '1. first item in the list,\n2. second item in the list,\n3. third and last item in the list');
    assert.equal(numberedListFormatter()('The plan: Number 1, edit @index.ts. 2) run tests. Number three: commit.'),
        'The plan:\n1. edit @index.ts.\n2. run tests.\n3. commit.');
    assert.equal(numberedListFormatter()('One, buy bread; two, buy milk.'), '1. buy bread;\n2. buy milk.');
});

test('live formatting only appends; list state survives clips but not recordings', () => {
    const format = numberedListFormatter();
    assert.equal(format('Checklist:'), 'Checklist:');
    assert.equal(format('Number one, install the package'), '\n1. install the package');
    assert.equal(format('and check the version.'), ' and check the version.');
    assert.equal(format('Two, run the tests. Three, commit.'), '\n2. run the tests.\n3. commit.');
    assert.equal(numberedListFormatter()('Two, run the tests.'), 'Two, run the tests.');
});

test('leave counting, quantities, versions, ambiguous prose and existing lists alone', () => {
    for (const text of ['One, two, three, go!', 'Number one, two, three.', 'Buy one egg, two apples, three pears.',
        'Use version 1.2.3 on port 3000.', 'My number one priority is shipping.', 'One, maybe.', '1. Alpha\n2. Beta']) {
        assert.equal(numberedListFormatter()(text), text);
    }
});
