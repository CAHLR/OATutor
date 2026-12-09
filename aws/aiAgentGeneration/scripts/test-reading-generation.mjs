import test from 'node:test';
import assert from 'node:assert/strict';
import { generateGroundedReading, validateReadingGeneration } from '../reading-generation.mjs';
import { readingQuestionCount } from '../reading-feedback.mjs';
import { validateReadingAssessment } from '../reading-assessment.mjs';

const source = 'SOURCE OUTLINE\n' +
    '<course_context>\nchunk_id: water::opening\nsection: The problem\n' +
    'content: This short essay asks how a town can keep its streets cool.\nconcepts: heat\n</course_context>\n' +
    '<course_context>\nchunk_id: water::response\nsection: The response\n' +
    'prompt: An infiltration basin briefly holds stormwater so it can sink into soil and recharge groundwater.\n</course_context>';
const quiz = { question: 'How does an infiltration basin recharge groundwater?', evidence_ids: ['p2'] };
const overview = { points: [
    { text: 'The essay asks how a town can keep its streets cool.', evidence_ids: ['p1'] },
    { text: 'It describes infiltration basins as a way to replenish groundwater.', evidence_ids: ['p2'] },
] };

test('a question must cite supplied passages and contain one question', () => {
    assert.deepEqual(validateReadingGeneration(quiz, source, 'quiz').chunkIds, ['water::response']);
    for (const invalid of [{ ...quiz, evidence_ids: ['p3'] }, { ...quiz, evidence_ids: [] },
        { ...quiz, question: 'Why? How?' }, { ...quiz, question: '' }]) {
        assert.throws(() => validateReadingGeneration(invalid, source, 'quiz'));
    }
    assert.equal(readingQuestionCount('In “What Makes a Town Hot?”, what problem is raised?'), 1);
});

test('known citation-shaped IDs are private without banning ordinary technical symbols', () => {
    for (const question of ['What is described in passage p1?', 'How does water move (p2)?', 'What can you infer from excerpt **p1**?']) {
        assert.throws(() => validateReadingGeneration({ ...quiz, question }, source, 'quiz'), /Internal evidence reference/);
    }
    assert.throws(() => validateReadingGeneration({ points: [{ text: 'In passage p1, the opening introduces the problem.', evidence_ids: ['p1'] }] }, source, 'overview'), /Internal evidence reference/);
    assert.doesNotThrow(() => validateReadingGeneration({ ...quiz, question: 'What value does p1 represent?' }, source, 'quiz'));
});

test('an unfamiliar essay can be summarized without a named conclusion, and length is a target', () => {
    const result = validateReadingGeneration(overview, source, 'overview');
    assert.match(result.response, /available excerpts/);
    assert.deepEqual(result.chunkIds, ['water::opening', 'water::response']);
    assert.doesNotThrow(() => validateReadingGeneration({ points: [
        { ...overview.points[0], text: 'word '.repeat(110) },
        { ...overview.points[1], text: 'word '.repeat(60) },
    ] }, source, 'overview'));
    assert.throws(() => validateReadingGeneration({ points: [{ text: 'Made up', evidence_ids: ['p3'] }] }, source, 'overview'));
});

test('a summary renders separate citations without dropping a grounded point', () => {
    const points = [
        { text: 'The opening raises the problem (p1).', evidence_ids: ['p1'] },
        { text: 'The response follows [p1, p2].', evidence_ids: ['p1', 'p2'] },
    ];
    const result = validateReadingGeneration({ points }, source, 'overview');
    assert.equal(result.response, 'From the available excerpts:\n\n- The opening raises the problem.\n- The response follows.');
    assert.deepEqual(result.chunkIds, ['water::opening', 'water::response']);
    assert.throws(() => validateReadingGeneration({ points: [{ ...points[1], evidence_ids: ['p2'] }] },
        source, 'overview'), /Internal evidence reference/);
});

test('all categories use the same evidence contract and retain the student request', async () => {
    const request = 'Quiz me on the essay about stormwater';
    for (const [mode, question, instruction] of [
        ['terms', 'What does “infiltration basin” mean in this reading?', 'copy the exact words'],
        ['arguments', quiz.question, 'a reason supporting it'],
        ['structure', 'What role does the question about cool streets play in the opening?', 'what a passage does'],
    ]) {
        const openai = { chat: { completions: { async create(params) {
            const data = JSON.parse(params.messages[1].content);
            assert.equal(data.request, request);
            assert.match(data.passages[1].text, /infiltration basin/);
            assert.match(params.messages[0].content, new RegExp(instruction));
            assert.match(params.messages[0].content, /Distinguish the author’s claims/);
            const properties = params.response_format.json_schema.schema.properties;
            assert.deepEqual(Object.keys(properties), [mode === 'terms' ? 'term' : 'question', 'evidence_ids']);
            assert.deepEqual(properties.evidence_ids.items.enum, ['p1', 'p2']);
            const output = { ...(mode === 'terms' ? { term: 'infiltration basin' } : { question }),
                evidence_ids: [mode === 'structure' ? 'p1' : 'p2'] };
            return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(output) } }] };
        } } } };
        const result = await generateGroundedReading(openai, request, { source, kind: 'quiz', mode });
        assert.equal(result.response, question);
    }
});

test('a structure question can use a single passage with no headings', async () => {
    const essay = '<course_context>\nchunk_id: essay::only\ncontent: The essay opens with a story to illustrate the risk of flooding.\n</course_context>';
    const question = 'How does the opening story introduce the subject of the essay?';
    const openai = { chat: { completions: { async create() {
        return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ question, evidence_ids: ['p1'] }) } }] };
    } } } };
    const result = await generateGroundedReading(openai, 'Quiz me on the structure', { source: essay, kind: 'quiz', mode: 'structure' });
    assert.equal(result.response, question);
    assert.deepEqual(result.chunkIds, ['essay::only']);
});

test('key-term mode rejects full questions and terms absent from the cited passage', () => {
    for (const term of ['What is the purpose of an infiltration basin?', 'An infiltration basin briefly holds stormwater so', 'thermal inversion', '']) {
        assert.throws(() => validateReadingGeneration({ term, evidence_ids: ['p2'] }, source, 'quiz', 'terms'), /Key term/);
    }
    assert.throws(() => validateReadingGeneration({ term: 'infiltration basin', evidence_ids: ['p1'] },
        source, 'quiz', 'terms'), /Key term/);
});

test('a short statement from a passage is not a key term', () => {
    const found = '<course_context>\nchunk_id: essay::only\ncontent: Property is impossible.\n</course_context>';
    assert.throws(() => validateReadingGeneration({ term: 'Property is impossible', evidence_ids: ['p1'] },
        found, 'quiz', 'terms'), /short noun phrase/);
});

test('unavailable, refused, truncated, and malformed generations fail without inventing a question', async () => {
    for (const choices of [[], [{ finish_reason: 'length' }],
        [{ finish_reason: 'stop', message: { refusal: 'No' } }],
        [{ finish_reason: 'stop', message: { content: 'not JSON' } }]]) {
        const openai = { chat: { completions: { async create() { return { choices }; } } } };
        const result = await generateGroundedReading(openai, 'Quiz me', { kind: 'quiz', source });
        assert(result.validationFailed);
        assert.deepEqual(result.chunkIds, []);
    }
    const noSource = await generateGroundedReading({}, 'Quiz me', { kind: 'quiz', source: '' });
    assert.equal(noSource.validationFailureReason, 'no_source_passages');
});

test('feedback addresses the learner directly and can name a quoted source title', () => {
    const result = validateReadingAssessment({
        claims: [{ claim: 'Infiltration blocks recharge.', status: 'contradicted',
            evidence_quote: 'it can sink into soil and recharge groundwater' }],
        explanation: 'In “Where Does Water Go?”, the student claim contradicts the reading.',
    }, source);
    assert.match(result.response, /your claim/);
});
