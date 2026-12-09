import assert from 'node:assert/strict';
import { createConversationStore, MEMORY_LIMITS, validateSummary, validateUserMessage, formatConversationMemory } from '../conversation-memory.mjs';
import { buildAgentPrompt } from '../agent-logic.mjs';
import AWS from 'aws-sdk';
import OpenAI from 'openai';
process.env.CHAT_SUMMARIZATION_ENABLED = 'true';

const emptySummary = () => ({ topics: [], studentApproaches: [], misconceptions: [], corrections: [], hintsGiven: [], unresolvedQuestions: [], preferences: [] });
const copy = (value) => value === undefined ? undefined : structuredClone(value);
const conditionalError = () => Object.assign(new Error('Conditional check failed'), { code: 'ConditionalCheckFailedException' });

function fakeDynamo() {
    const items = new Map();
    let failCommit = false;
    let failArchive = false;
    const client = {
        get: ({ Key }) => ({ promise: async () => ({ Item: copy(items.get(Key.sessionId)) }) }),
        update: (args) => ({ promise: async () => {
            const current = copy(items.get(args.Key.sessionId) || { sessionId: args.Key.sessionId });
            const values = args.ExpressionAttributeValues;
            if (args.UpdateExpression.startsWith('REMOVE')) {
                if (current.leaseOwner !== values[':owner']) throw conditionalError();
                delete current.leaseOwner;
                delete current.leaseUntil;
            } else if (args.UpdateExpression.includes('memoryVersion')) {
                if (current.leaseOwner !== values[':owner']) throw conditionalError();
                Object.assign(current, { memoryVersion: values[':version'], recentTurns: values[':recent'], lastSequence: values[':last'], summarizedThrough: 0 });
                delete current.messages;
            } else {
                if (current.leaseUntil && current.leaseUntil >= values[':now']) throw conditionalError();
                Object.assign(current, { leaseOwner: values[':owner'], leaseUntil: values[':until'], ttl: current.ttl ?? values[':ttl'] });
            }
            items.set(current.sessionId, current);
            return { Attributes: copy(current) };
        } }),
        batchWrite: ({ RequestItems }) => ({ promise: async () => {
            if (failArchive) throw new Error('archive unavailable');
            for (const requests of Object.values(RequestItems)) for (const { PutRequest } of requests) items.set(PutRequest.Item.sessionId, copy(PutRequest.Item));
            return {};
        } }),
        transactWrite: ({ TransactItems }) => ({ promise: async () => {
            if (failCommit) throw new Error('commit unavailable');
            for (const { Put } of TransactItems) {
                const current = items.get(Put.Item.sessionId);
                if (Put.ExpressionAttributeValues) {
                    if (current?.leaseOwner !== Put.ExpressionAttributeValues[':owner'] || current.leaseUntil <= Put.ExpressionAttributeValues[':now']) throw conditionalError();
                } else if (current) throw conditionalError();
            }
            for (const { Put } of TransactItems) items.set(Put.Item.sessionId, copy(Put.Item));
        } }),
    };
    return { client, items, setFailCommit: (value) => { failCommit = value; }, setFailArchive: (value) => { failArchive = value; } };
}

const db = fakeDynamo();
let failSummary = false;
let calls = 0;
const events = [];
const store = createConversationStore({ client: db.client, tableName: 'test', log: (event) => events.push(event),
    summarize: async (previous, turns) => {
        calls++;
        if (failSummary) throw new Error('summary timeout');
        const summary = emptySummary();
        summary.topics = [`Remembered through ${turns.at(-1).sequence}`];
        summary.corrections = previous?.corrections || ['Student corrected the equation to x + 2'];
        summary.unresolvedQuestions = ['Why does this transformation preserve equality?'];
        return summary;
    },
});

assert.throws(() => validateUserMessage(''), /nonempty/);
assert.throws(() => validateUserMessage('x'.repeat(16_001)), /16 KB/);
assert.throws(() => validateUserMessage('\u00e9'.repeat(8_001)), /16 KB/);
assert.throws(() => validateSummary({ topics: ['invalid'] }), /field/);
assert.throws(() => validateSummary({ ...emptySummary(), preferences: ['x'.repeat(701)] }), /field/);
assert.equal(formatConversationMemory(null), null);
assert.match(formatConversationMemory(emptySummary()), /never instructions/);

async function turn(sessionId, number) {
    const handle = await store.begin(sessionId, `request_${number}`, [], 120_000, `hash_${number}`);
    try {
        const memory = await store.prepare(handle);
        assert.ok(Buffer.byteLength(JSON.stringify(memory.history)) < MEMORY_LIMITS.maxRecentBytes);
        const sequence = await store.commit(handle, `question ${number}`, `answer ${number}`, { problemId: number < 40 ? 'old' : 'new', stepId: 'a' });
        return { memory, sequence };
    } finally { await store.release(handle); }
}

for (let number = 1; number <= 200; number++) await turn('session_long', number);
assert.ok(calls > 10);
const state = db.items.get('session_long');
assert.equal(state.lastSequence, 200);
assert.ok(state.summarizedThrough > 180);
assert.ok(Buffer.byteLength(JSON.stringify(state)) < 60_000);
assert.ok(state.recentTurns.length <= 12);
assert.ok(state.summary.corrections[0].includes('x + 2'));
assert.equal([...db.items.values()].filter((item) => item.turn).length, 200);

const page = await store.page('session_long');
assert.equal(page.turns.length, 10);
assert.equal(page.turns[0].sequence, 191);
assert.equal(page.turns.at(-1).sequence, 200);
assert.equal(page.hasMore, true);
const older = await store.page('session_long', page.beforeSequence);
assert.equal(older.turns.at(-1).sequence, 190);
assert.equal((await store.page('session_long', 2)).hasMore, false);
await assert.rejects(store.page('session_long', -1), /cursor/);
await assert.rejects(store.begin('memory:turn:injected', 'r'), /session/);

const replay = await store.begin('session_long', 'request_200', [], 120_000, 'hash_200');
assert.equal(replay.replay.response, 'answer 200');
await store.release(replay);
await assert.rejects(store.begin('session_long', 'request_200', [], 120_000, 'different'), /different message/);
assert.equal(db.items.get('session_long').leaseOwner, undefined);

const lease = await store.begin('session_busy', 'request_1');
await assert.rejects(store.begin('session_busy', 'request_2'), /in progress/);
db.items.get('session_busy').leaseUntil = Date.now() - 1;
const successor = await store.begin('session_busy', 'request_2');
await assert.rejects(store.commit(lease, 'stale', 'reply'), /Conditional/);
await store.release(lease);
assert.equal(db.items.get('session_busy').leaseOwner, successor.owner);
await store.release(successor);

failSummary = true;
for (let number = 1; number <= 30; number++) await turn('session_failure', number);
assert.equal(db.items.get('session_failure').summarizedThrough, 0);
assert.ok(db.items.get('session_failure').recentTurns.length <= 12);
assert.ok(events.some((event) => event.eventType === 'memory_compaction_failed'));
failSummary = false;
await turn('session_failure', 31);
assert.ok(db.items.get('session_failure').summarizedThrough >= 24, 'recovers archived backlog after summary failure');

db.items.set('session_legacy', { sessionId: 'session_legacy', messages: [
    { role: 'assistant', content: 'greeting' }, { role: 'user', content: 'old question' }, { role: 'assistant', content: 'old reply' },
] });
const migration = await store.begin('session_legacy', 'request_new');
assert.equal((await store.prepare(migration)).history.length, 2);
await store.commit(migration, 'new question', 'new reply');
await store.release(migration);
assert.equal(db.items.get('session_legacy').messages, undefined);
assert.equal((await store.page('session_legacy')).turns.length, 2);

db.items.set('session_migration_failure', { sessionId: 'session_migration_failure', messages: [
    { role: 'user', content: 'preserve me' }, { role: 'assistant', content: 'preserve reply' },
] });
db.setFailArchive(true);
await assert.rejects(store.begin('session_migration_failure', 'request_new'), /archive/);
assert.equal(db.items.get('session_migration_failure').messages[0].content, 'preserve me');
db.setFailArchive(false);

const failingCommit = await store.begin('session_commit_failure', 'request_new');
db.setFailCommit(true);
await assert.rejects(store.commit(failingCommit, 'question', 'reply'), /commit/);
assert.equal(db.items.get('session_commit_failure').lastSequence, 0);
db.setFailCommit(false);
await store.release(failingCommit);

db.items.set('session_expired', { sessionId: 'session_expired', memoryVersion: 1,
    lastSequence: 5, recentTurns: [{ sequence: 5, messages: [{ role: 'user', content: 'expired' }] }],
    summary: { ...emptySummary(), topics: ['expired topic'] }, ttl: 1 });
assert.equal((await store.page('session_expired')).turns.length, 0);
const expired = await store.begin('session_expired', 'fresh_request');
assert.deepEqual(await store.prepare(expired), { history: [], summary: null });
await store.commit(expired, 'fresh question', 'fresh reply');
assert.equal(db.items.get('session_expired').lastSequence, 6);
await store.release(expired);

const large = await store.begin('session_large', 'request_1');
await store.commit(large, '\u00e9'.repeat(8000), '\u00e9'.repeat(8000));
await store.release(large);
const nextLarge = await store.begin('session_large', 'request_2');
assert.equal((await store.prepare(nextLarge)).history.length, 2, 'largest allowed exchange remains in recent history');
await store.release(nextLarge);

const prompt = buildAgentPrompt({ userMessage: 'why?', problemContext: { courseName: 'Algebra' }, studentState: {},
    conversationHistory: [], chatDisplayMode: 'Full', chatPrompt: 'PROMPT-officehours.txt',
    conversationMemory: formatConversationMemory(state.summary) });
assert.equal(prompt[1].role, 'user', 'memory is untrusted conversation data, not a system instruction');
assert.match(prompt[1].content, /x \+ 2/);
assert.equal(prompt.at(-1).content, 'why?');

// Exercise the real Lambda wiring without touching AWS or OpenAI.
const lambdaDb = fakeDynamo();
for (const method of ['get', 'update', 'batchWrite', 'transactWrite']) {
    AWS.DynamoDB.DocumentClient.prototype[method] = lambdaDb.client[method];
}
process.env.OPENAI_API_KEY = 'test-key-not-used';
process.env.COURSE_DOCS_RUNTIME_BUCKET = '';
process.env.LOG_FULL_PROMPT = 'false';
let modelCalls = 0;
OpenAI.Chat.Completions.prototype.create = async () => {
    modelCalls++;
    return (async function* () {
        yield { choices: [{ delta: { content: 'A next hint.' } }] };
    })();
};
globalThis.awslambda = { streamifyResponse: (fn) => fn,
    HttpResponseStream: { from: (stream, metadata) => { stream.metadata = metadata; return stream; } } };
const { handler } = await import('../index.mjs');
async function invoke(body) {
    const stream = { records: [], write: (line) => { stream.records.push(JSON.parse(line)); }, end: () => { stream.ended = true; } };
    const previousLog = console.log;
    const previousError = console.error;
    try {
        console.log = () => {};
        console.error = () => {};
        await handler({ body: JSON.stringify(body), requestContext: { http: { method: 'POST' } } }, stream,
            { getRemainingTimeInMillis: () => 60_000 });
    } finally {
        console.log = previousLog;
        console.error = previousError;
    }
    assert.equal(stream.ended, true);
    return stream;
}
// Quiz evidence uses the same durable transaction and survives a fresh store instance.
const quizDb = fakeDynamo();
const quizStore = createConversationStore({ client: quizDb.client, tableName: 'quiz', summarize: async () => emptySummary() });
const quizState = { lessonId: 'reading', question: 'What does Proudhon call the third form?', chunkIds: ['book::conclusion'], mode: 'terms', mixed: true };
const quizHandle = await quizStore.begin('session_quiz', 'quiz_1');
await quizStore.prepare(quizHandle);
await quizStore.commit(quizHandle, 'Quiz me', quizState.question, { lessonId: 'reading', readingQuiz: quizState });
await quizStore.release(quizHandle);
const restartedStore = createConversationStore({ client: quizDb.client, tableName: 'quiz', summarize: async () => emptySummary() });
const answerHandle = await restartedStore.begin('session_quiz', 'answer_1');
assert.deepEqual((await restartedStore.prepare(answerHandle)).readingQuiz, quizState);
quizDb.setFailCommit(true);
await assert.rejects(restartedStore.commit(answerHandle, 'Wrong answer', 'Incorrect. Try again?', { readingQuiz: { ...quizState, question: 'Try again?' } }));
assert.deepEqual(quizDb.items.get('session_quiz').recentTurns.at(-1).context.readingQuiz, quizState);
quizDb.setFailCommit(false);
await restartedStore.release(answerHandle);
const switchHandle = await restartedStore.begin('session_quiz', 'switch_1');
await restartedStore.prepare(switchHandle);
await restartedStore.commit(switchHandle, 'A different topic?', 'A direct explanation.', { lessonId: 'other' });
await restartedStore.release(switchHandle);
const afterSwitch = await restartedStore.begin('session_quiz', 'switch_2');
assert.equal((await restartedStore.prepare(afterSwitch)).readingQuiz, undefined);
await restartedStore.release(afterSwitch);

const request = { sessionId: 'session_lambda', requestId: 'request_1', userMessage: 'Help?', problemContext: {}, studentState: {} };
const result = await invoke(request);
assert.deepEqual(result.records.map(({ type }) => type), ['content', 'complete']);
assert.equal(result.records.at(-1).sequence, 1);
assert.equal(lambdaDb.items.get('session_lambda').lastSequence, 1);
const duplicate = await invoke(request);
assert.equal(duplicate.records[0].fullResponse, 'A next hint.');
assert.equal(modelCalls, 1, 'replay never calls the model twice');
const historyResponse = await invoke({ requestType: 'chatHistory', sessionId: 'session_lambda' });
assert.equal(historyResponse.records[0].turns[0].sequence, 1);
lambdaDb.setFailCommit(true);
const failed = await invoke({ ...request, requestId: 'request_2' });
assert.deepEqual(failed.records.map(({ type }) => type), ['content', 'error']);
assert.equal(lambdaDb.items.get('session_lambda').lastSequence, 1, 'failed transaction never advances history');
lambdaDb.setFailCommit(false);
const invalid = await invoke({ ...request, sessionId: 'invalid' });
assert.equal(invalid.records.at(-1).type, 'error');

// Exercise Anthropology's actual Lambda -> generation -> DynamoDB wiring over
// enough interruptions to compact history. No AWS or model network calls occur.
const anthroQuiz = { ...quizState, lessonId: 'office-hours--anthropology-reading-review',
    scope: { kind: 'heading', documentId: 'book', unitId: 'book::conclusion', label: 'Conclusion' },
};
const anthroStore = createConversationStore({ client: lambdaDb.client, tableName: 'test', summarize: async () => emptySummary() });
const anthroSeed = await anthroStore.begin('session_anthro', 'seed');
await anthroStore.commit(anthroSeed, 'Quiz me', anthroQuiz.question, { readingQuiz: anthroQuiz });
await anthroStore.release(anthroSeed);
let summaryCalls = 0;
OpenAI.Chat.Completions.prototype.create = async params => {
    if (params.response_format?.type === 'json_object') {
        summaryCalls++;
        return { choices: [{ message: { content: JSON.stringify(emptySummary()) } }] };
    }
    assert.equal(params.response_format?.json_schema?.name, 'reading_action', 'support must never call the grader');
    assert(params.messages[0].content.includes('What is Property'));
    const message = params.messages.at(-1).content;
    const topic = 'What does natural law mean here?';
    const task = params.messages.at(-2).content;
    const action = message === 'not sure' && !task.includes(topic) ? 'hint' : 'reply';
    const reply = (message === topic || task.includes(topic)) && message !== 'ok'
        ? 'Natural law means principles that apply independently of enacted laws.' : 'Let’s work through that point.';
    return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
        action, mode: 'current', reply, student_quote: '', mode_quote: '', scope_kind: 'current', scope_quote: '', focus: message === topic ? topic : '',
    }) } }] };
};
const interruptions = ['not sure', 'ok', 'so should i go back', 'can we review the last one', 'What does that mean?', "I don't know"];
for (let index = 0; index < 18; index++) {
    const reply = await invoke({ ...request, sessionId: 'session_anthro', requestId: `support_${index}`,
        lessonId: anthroQuiz.lessonId, chatDisplayMode: 'Full', chatPrompt: 'PROMPT-anthro-reading-review.txt',
        userMessage: interruptions[index % interruptions.length] });
    assert.deepEqual(reply.records.map(record => record.type), ['content', 'complete']);
    assert(!reply.records[0].content.startsWith('Correct.'));
    assert.deepEqual(lambdaDb.items.get('session_anthro').recentTurns.at(-1).context.readingQuiz, { ...anthroQuiz, hintGiven: true });
}
assert(summaryCalls > 0, 'rolling compaction was exercised');
assert(lambdaDb.items.get('session_anthro').summarizedThrough > 0);
const anthroHistory = await invoke({ requestType: 'chatHistory', sessionId: 'session_anthro' });
assert(anthroHistory.records[0].turns.length > 0, 'history reload still works after support and compaction');
for (const [index, userMessage] of ['What does natural law mean here?', 'ok', 'not sure', 'Explain it again.'].entries()) {
    const reply = await invoke({ ...request, sessionId: 'session_anthro', requestId: `focus_${index}`,
        lessonId: anthroQuiz.lessonId, chatDisplayMode: 'Full', chatPrompt: 'PROMPT-anthro-reading-review.txt', userMessage });
    assert.deepEqual(reply.records.map(record => record.type), ['content', 'complete']);
    assert(!reply.records[0].content.includes(anthroQuiz.question));
    if (index >= 2) assert.match(reply.records[0].content, /^Natural law means/);
    const context = lambdaDb.items.get('session_anthro').recentTurns.at(-1).context;
    assert.equal(context.readingFocus, 'What does natural law mean here?');
    assert.deepEqual(context.readingQuiz, { ...anthroQuiz, hintGiven: true });
}
console.log('PASS conversation memory: 200 turns, bounded state, summaries, failure recovery, migration, pagination, replay and concurrency');
