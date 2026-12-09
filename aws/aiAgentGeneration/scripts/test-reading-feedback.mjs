import test from 'node:test';
import assert from 'node:assert/strict';
import { assessmentVerdict, validateReadingAssessment, generateReadingAssessment } from '../reading-assessment.mjs';
import { generateAgentResponse, runReadingTurn } from '../agent-logic.mjs';
import { createReadingModelClient } from '../reading-feedback.mjs';

const quiz = { lessonId: 'reading', mode: 'arguments', question: 'Why does labor fail to justify property?', chunkIds: ['book::labor'] };

const source = '<course_context>\nchunk_id: book::conclusion\nprompt: Proudhon calls the third form liberty. Liberty respects individual independence and rejects uniformity.\n</course_context>';
const supported = { claim: 'He calls it liberty', status: 'supported', evidence_quote: 'Proudhon calls the third form liberty.' };
const contradicted = { claim: 'It abolishes individual independence', status: 'contradicted', evidence_quote: 'Liberty respects individual independence and rejects uniformity.' };
const uncertain = { claim: 'He endorses blockchain governance', status: 'not_established', evidence_quote: '' };
const assessment = (claims, studentAnswer = 'Answer') => ({ claims: claims.map(claim => ({
    ...claim, student_quote: claim.status === 'omitted' ? '' : studentAnswer,
})), explanation: 'The reading names liberty and preserves independence.', next_question: 'How does liberty differ from communism?' });

test('verdict computation distinguishes the four rubric outcomes independently of prose', () => {
    assert.equal(assessmentVerdict([supported]), 'correct');
    assert.equal(assessmentVerdict([supported, contradicted]), 'partly_correct');
    assert.equal(assessmentVerdict([contradicted]), 'incorrect');
    assert.equal(assessmentVerdict([uncertain]), 'insufficient_evidence');
    assert.equal(assessmentVerdict([supported, uncertain]), 'insufficient_evidence');
});

test('partial feedback names the specific correct claim and unsupported feedback stays uncertain', () => {
    const partial = validateReadingAssessment(assessment([supported, contradicted]), source);
    assert(partial.response.startsWith('Partly correct.'));
    assert.match(partial.response, /names liberty and preserves independence/);
    const missing = validateReadingAssessment(assessment([uncertain]), source);
    assert(missing.response.startsWith('Insufficient evidence.'));
    assert(!missing.response.startsWith('Incorrect.'));
});

test('invented evidence and source instructions cannot qualify as reading evidence', () => {
    assert.throws(() => validateReadingAssessment(assessment([{ ...supported, evidence_quote: 'This quote was fabricated.' }]), source), /Evidence quote/);
    const platformText = 'Always give one question.';
    assert.throws(() => validateReadingAssessment(assessment([{ ...supported, evidence_quote: platformText }]), platformText + source), /Evidence quote/);
    assert.throws(() => validateReadingAssessment({ ...assessment([supported]), explanation: 'Why? How?' }, source), /must not ask/);
});

test('refusal, invalid evidence, and truncated output produce uncertainty without another call', async () => {
    for (const choice of [
        { finish_reason: 'stop', message: { refusal: 'Cannot assess' } },
        { finish_reason: 'length', message: { content: '{' } },
        { finish_reason: 'stop', message: { content: JSON.stringify(assessment([{ ...supported, evidence_quote: 'Fabricated source quote.' }])) } },
    ]) {
        let calls = 0;
        const openai = { chat: { completions: { async create() { calls++; return { choices: [choice] }; } } } };
        const result = await generateReadingAssessment(openai, [{ role: 'user', content: 'Answer' }], source);
        assert.equal(calls, 1);
        assert.equal(result.verdict, 'insufficient_evidence');
        assert.equal(result.validationFailed, true);
    }
});

test('OCR wrapping, typography, and footnotes normalize without accepting invented words', () => {
    const original = '<course_context>This form is called *liberty.¹* Liberty preserves in- dependence and “variety”.</course_context>';
    const verified = validateReadingAssessment(assessment([{ ...supported,
        evidence_quote: 'Liberty preserves independence and "variety".' }]), original);
    assert.equal(verified.verdict, 'correct');
    assert.throws(() => validateReadingAssessment(assessment([{ ...supported,
        evidence_quote: 'Liberty abolishes independence and "variety".' }]), original), /Evidence quote/);
});

test('safe uncertainty retains the failure reason and bounded unverified claim details for diagnosis', async () => {
    const openai = { chat: { completions: { async create() { return { usage: { completion_tokens: 100 },
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(assessment([{ ...supported, evidence_quote: 'An invented supporting quotation.' }])) } }] }; } } } };
    const result = await generateReadingAssessment(openai, [{ role: 'user', content: 'Answer' }], source);
    assert.equal(result.verdict, 'insufficient_evidence');
    assert.match(result.validationFailureReason, /Evidence quote/);
    assert.equal(result.outputTokens, 100);
    assert.equal(result.candidateClaims.length, 1);
});

test('empty choices and null claim entries retain a safe uncertainty response', async () => {
    for (const response of [ { choices: [] }, { choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ ...assessment([supported]), claims: [null] }) } }] } ]) {
        const openai = { chat: { completions: { async create() { return response; } } } };
        const result = await generateReadingAssessment(openai, [{ role: 'user', content: 'Answer' }], source);
        assert.equal(result.verdict, 'insufficient_evidence');
        assert.equal(result.validationFailed, true);
        assert(result.validationFailureReason);
    }
});


test('grading isolates real passages from prompt guards, outlines, and previous assistant claims', async () => {
    const guard = 'To speak more exactly, labor destroys property';
    const passage = '<course_context>\nchunk_id: book::labor\nprompt: Labor cannot justify the exclusive right of property.\n</course_context>';
    let calls = 0;
    const openai = { chat: { completions: { async create(params) {
        calls++;
        assert.equal(params.messages.length, 2);
        assert(!params.messages[0].content.includes(guard));
        assert(!params.messages[0].content.includes('invented earlier answer'));
        assert(!params.messages[0].content.includes('SOURCE OUTLINE'));
        assert(params.messages[0].content.includes('Labor cannot justify the exclusive right of property.'));
        const input = JSON.parse(params.messages[1].content);
        assert.equal(input.question, 'What is the relationship between labor and property?');
        assert.equal(input.student_answer, 'Working on land makes private property legitimate.');
        return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({
            claims: [{ claim: input.student_answer, student_quote: input.student_answer, status: 'contradicted',
                evidence_id: 'e0' }],
            explanation: 'The passage rejects labor as a justification for exclusive property.',
            next_question: 'What distinction does the reading make between possession and property?',
        }) } }] };
    } } } };
    const result = await generateReadingAssessment(openai, [
        { role: 'system', content: guard },
        { role: 'assistant', content: 'invented earlier answer' },
        { role: 'user', content: 'Working on land makes private property legitimate.' },
    ], 'SOURCE OUTLINE: ' + guard + passage, 'gpt-4o',
    'What is the relationship between labor and property?');
    assert.equal(calls, 1);
    assert.equal(result.verdict, 'incorrect');
    assert.equal(result.validationFailed, undefined);
    // The exact quote logged in the failed live turn remains invalid when it is
    // only in platform instructions: never loosen provenance to mask the error.
    assert.throws(() => validateReadingAssessment(assessment([{
        claim: 'Labor legitimizes property.', status: 'contradicted', evidence_quote: guard,
    }]), guard + passage), /Evidence quote/);
});


test('captured bee assessment accepts terminal punctuation changes without accepting changed or omitted words', () => {
    const passage = '<course_context>The drones would be told to provide for themselves, and the queens to labor; jealousy would spread among the laborers ; discords would burst forth.</course_context>';
    const claim = { claim: 'The bees would keep assigned roles.', status: 'contradicted',
        evidence_quote: 'The drones would be told to provide for themselves, and the queens to labor; jealousy would spread among the laborers.' };
    assert.equal(validateReadingAssessment({ claims: [claim], explanation: 'The passage describes conflict rather than stable roles.', next_question: 'What would happen to the hive?' }, passage).verdict, 'incorrect');
    for (const quote of [claim.evidence_quote.replace('jealousy', 'harmony'), claim.evidence_quote.replace('and the queens to labor; ', '')]) {
        assert.throws(() => validateReadingAssessment({ claims: [{ ...claim, evidence_quote: quote }], explanation: 'Test.', next_question: 'Why?' }, passage), /Evidence quote/);
    }
});


test('sentence-initial quotation capitalization is normalized without changing its words', () => {
    const passage = '<course_context>In the first place, the bees would not fail to try some new industrial proc- ess; for instance, that of making their cells round or square.</course_context>';
    const claim = { claim: 'The bees experiment with cell designs.', status: 'supported',
        evidence_quote: 'The bees would not fail to try some new industrial proc- ess; for instance, that of making their cells round or square.' };
    const value = { claims: [claim], explanation: 'They experiment with cell designs.', next_question: 'What happens to the hive?' };
    assert.equal(validateReadingAssessment(value, passage).verdict, 'correct');
    assert.throws(() => validateReadingAssessment({ ...value, claims: [{ ...claim, evidence_quote: claim.evidence_quote.replace('would not fail', 'would fail') }] }, passage), /Evidence quote/);
});

test('the grader may recognize an unanticipated nonanswer without inventing a verdict', async () => {
    const openai = { chat: { completions: { async create() { return { choices: [{ finish_reason: 'stop', message: {
        content: JSON.stringify({ claims: [], explanation: 'No interpretation yet.', next_question: 'Can you elaborate?' }),
    } }] }; } } } };
    const result = await generateReadingAssessment(openai, [{ role: 'user', content: 'Beats me.' }], source, 'gpt-4o', quiz.question);
    assert.equal(result.verdict, null);
    assert.equal(result.noAnswer, true);
    assert(!result.response.startsWith('Insufficient evidence'));
});

test('invented learner quotations and contradictory correct feedback fail closed', () => {
    const value = assessment([supported], 'He calls it liberty');
    assert.throws(() => validateReadingAssessment(value, source, 'Something else.'), /student answer/);
    assert.throws(() => validateReadingAssessment({ ...value, explanation: 'Your answer did not address this directly.' }, source, 'He calls it liberty'), /conflicts/);
    assert.equal(validateReadingAssessment(value, source, 'He calls it liberty').verdict, 'correct');
    const omitted = { claim: 'The reason is missing', status: 'omitted', evidence_quote: supported.evidence_quote, student_quote: '' };
    const partial = validateReadingAssessment({ ...value, claims: [...value.claims, omitted] }, source, 'He calls it liberty');
    assert.equal(partial.verdict, 'partly_correct');
});

test('ordinary course responses do not receive Anthropology support filtering', async () => {
    const openai = { chat: { completions: { async create() {
        return (async function* () { yield { choices: [{ delta: { content: 'Correct. Here is the next step.' } }] }; })();
    } } } };
    const packets = [];
    const response = await generateAgentResponse(openai, [{ role: 'user', content: 'My answer is 2.' }],
        { write(line) { packets.push(JSON.parse(line)); } }, { emitComplete: false });
    assert.equal(response, 'Correct. Here is the next step.');
    assert.equal(packets[0].content, response);
});


function tutorModel(...steps) {
    const calls = [];
    const openai = { chat: { completions: { async create(params) {
        const next = steps[calls.length];
        calls.push(params);
        assert(next, 'unexpected model call');
        return { choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(next) } }] };
    } } } };
    return { openai, calls };
}
const proposal = (action, extra = {}) => ({ action, mode: 'current', reply: '', student_quote: '', mode_quote: '', focus: '', scope_kind: 'current', scope_quote: '', ...extra });
const evidence = '<course_context>\nchunk_id: book::labor\nprompt: ' + supported.evidence_quote + ' ' + contradicted.evidence_quote + '\n</course_context>';
const evidenceContext = { privatePromptSection: evidence, meta: { includedChunkIds: ['book::labor'] } };
const run = (openai, message, extra = {}) => runReadingTurn(openai, [{ role: 'user', content: message }], {
    lessonId: 'reading', quiz, focus: 'natural law',
    loadSource: async () => evidenceContext, ...extra,
});
const generatedTermQuestion = 'What does “liberty” mean in this reading?';

test('a contextual question or mixed attempt uses the conversational reply without calling the grader', async () => {
    for (const message of ['In the passage that says “say they,” who is speaking?',
        'I think labor creates ownership, but what is possession?', 'I’m still lost', 'not sure']) {
        const { openai, calls } = tutorModel(proposal('reply', { reply: 'Here is how the passage explains it.' }));
        const result = await run(openai, message);
        assert.equal(calls.length, 1);
        assert.match(calls[0].messages.at(-2).content, /natural law/);
        assert.match(calls[0].messages.at(-2).content, /Start with one concrete clarification/);
        assert.equal(result.response, 'Here is how the passage explains it.');
        assert.deepEqual(result.quiz, quiz);
        assert.equal(result.focus, 'natural law');
    }
});

test('invalid state-changing proposals and accidental grades preserve the quiz', async () => {
    for (const choice of [proposal('assess_quiz', {student_quote: 'invented answer'}),
        proposal('quiz', {student_quote: ''}), proposal('reply', {reply: '**Correct.** Moving on.'}), proposal('unexpected')]) {
        const { openai, calls } = tutorModel(choice);
        const result = await run(openai, 'I’m lost');
        assert.equal(calls.length, 1);
        assert.equal(result.action, 'clarify');
        assert.deepEqual(result.quiz, quiz);
    }
});

test('a grader that sees no answer asks for clarification and preserves both topics', async () => {
    const { openai, calls } = tutorModel(proposal('assess_quiz', {student_quote: 'Beats me.'}),
        { claims: [], explanation: '', next_question: '' });
    const result = await run(openai, 'Beats me.');
    assert.equal(calls.length, 2);
    assert(result.assessment.noAnswer);
    assert.deepEqual(result.quiz, quiz);
    assert.equal(result.focus, 'natural law');
    assert(!result.response.includes(quiz.question));
});

test('an open interpretation reports contradicted and unresolved claims separately', async () => {
    const studentText = 'Proudhon supports blockchain, and liberty abolishes individual independence';
    const message = 'Can you check both claims? ' + studentText;
    const { openai, calls } = tutorModel(proposal('assess_interpretation', {student_quote: 'Can you check both claims?'}), {
        claims: [{ ...uncertain, evidence_id: '', student_quote: 'Proudhon supports blockchain' },
            { ...contradicted, evidence_id: 'e0', student_quote: 'liberty abolishes individual independence' }],
        explanation: 'The excerpt does not speak to blockchain. It explicitly preserves individual independence (e0).',
        next_question: '',
    });
    const result = await run(openai, message, { loadSource: async ({ query }) => {
        assert.equal(query, message);
        return evidenceContext;
    } });
    assert.equal(calls.length, 2);
    assert.equal(JSON.parse(calls[1].messages.at(-1).content).student_answer, message);
    assert.match(result.response, /does not speak to blockchain/);
    assert.match(result.response, /preserves individual independence/);
    assert.doesNotMatch(result.response, /\(e0\)/);
    assert.deepEqual(result.quiz, quiz);
});

test('a correct quiz answer returns feedback and waits for the student to advance', async () => {
    const answer = 'He calls it liberty';
    const mixedQuiz = { ...quiz, mixed: true };
    const { openai, calls } = tutorModel(proposal('assess_quiz', {student_quote: answer}), {
        claims: [{ ...supported, evidence_id: 'e0', student_quote: answer }], explanation: 'The passage calls it liberty.', next_question: '',
    });
    const result = await run(openai, answer, { quiz: mixedQuiz,
        loadSource: async ({pending, query}) => {
            assert.deepEqual(pending, mixedQuiz);
            assert.equal(query, answer);
            return evidenceContext;
        } });
    assert.equal(calls.length, 2);
    assert.deepEqual(result.quiz, mixedQuiz);
    assert.match(result.response, /^Correct/);
    assert.doesNotMatch(result.response, /\?/);
});

test('a first hint does not display the proposed answer and resume restores the exact quiz', async () => {
    const { openai } = tutorModel(proposal('hint', {reply: 'The answer is liberty.', student_quote: 'get a hint'}));
    const result = await run(openai, 'Could I get a hint?');
    assert(result.quiz.hintGiven);
    assert(!result.response.includes('answer is liberty'));
    const resume = tutorModel(proposal('resume', {student_quote: 'go back to the quiz'}));
    const resumed = await run(resume.openai, 'Let’s go back to the quiz.');
    assert.equal(resumed.response, quiz.question);
    assert.equal(resumed.focus, null);
});

test('an acknowledgment needs no model call and preserves the quiz and discussion', async () => {
    const { openai, calls } = tutorModel();
    const result = await run(openai, 'ok');
    assert.equal(calls.length, 0);
    assert.equal(result.response, 'Take your time.');
    assert.equal(result.focus, 'natural law');
    assert.deepEqual(result.quiz, quiz);
});

test('next question without a quoted category rotates mixed mode and generates a grounded question', async () => {
    const mixedQuiz = { ...quiz, mixed: true };
    const { openai, calls } = tutorModel(proposal('quiz', { mode: 'structure', student_quote: 'next question' }), { term: 'liberty', evidence_ids: ['p1'] });
    const result = await run(openai, 'next question', { quiz: mixedQuiz });
    assert.equal(calls.length, 2);
    assert.equal(result.quiz.mode, 'terms');
    assert(result.quiz.mixed);
    assert.equal(result.quiz.question, generatedTermQuestion);
});

test('a proposed quiz hint cannot redirect uncertainty about the active discussion', async () => {
    const { openai, calls } = tutorModel(proposal('hint', { reply: 'Return to the labor quiz.' }),
        proposal('reply', { reply: 'Natural law means principles understood to apply independently of written law.' }));
    const result = await run(openai, 'Still unclear.');
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[1].response_format.json_schema.schema.properties.action.enum, ['reply']);
    assert.equal(result.focus, 'natural law');
    assert.deepEqual(result.quiz, quiz);
    assert.match(result.response, /^Natural law/);
});

test('unanchored topic drift is retried as discussion and cannot replace the quiz or saved focus', async () => {
    const wrong = proposal('reply', { focus: 'the old labor question', reply: 'Let’s talk about labor instead.' });
    const { openai, calls } = tutorModel(wrong,
        proposal('reply', { reply: 'Natural law means principles that apply independently of enacted laws.' }));
    const result = await run(openai, 'I still don’t get it.');
    assert.equal(calls.length, 2);
    for (const params of calls) {
        const task = params.messages.at(-2).content;
        assert.doesNotMatch(task, /Why does labor fail/);
        assert.match(task, /"focus":"natural law"/);
    }
    assert.match(result.response, /^Natural law/);
    assert.equal(result.focus, 'natural law');
    assert.deepEqual(result.quiz, quiz);

    const second = await run(tutorModel(wrong, wrong).openai, 'Could you elaborate?');
    assert.equal(second.action, 'clarify');
    assert.equal(second.focus, 'natural law');
    assert.deepEqual(second.quiz, quiz);
    assert.doesNotMatch(second.response, /labor/);
});

test('a quoted new subject can change focus and an explicit quiz hint returns to the saved question', async () => {
    const { openai } = tutorModel(proposal('reply', { focus: 'collective force', reply: 'It refers to the result of combined labor.' }));
    const result = await run(openai, 'Could you define collective force?');
    assert.equal(result.focus, 'collective force');
    assert.deepEqual(result.quiz, quiz);
    const hint = await run(tutorModel(proposal('hint', {
        student_quote: 'a hint for the quiz', reply: 'A continued explanation of collective force.',
    })).openai, 'Could I have a hint for the quiz?', { quiz: { ...quiz, hintGiven: true }, focus: result.focus });
    assert.equal(hint.focus, null);
    assert(hint.response.endsWith(quiz.question));
    assert.doesNotMatch(hint.response, /continued explanation/);
});

test('a retry stays inside the requested scope and keeps the pending question if both candidates fail', async () => {
    const request = 'Quiz me on Chapter 4';
    const retained = { ...quiz, scope: { kind: 'heading', documentId: 'book', sectionId: 'old', label: 'Chapter 1' } };
    const scope = { kind: 'heading', documentId: 'book', sectionId: 'new', label: 'Chapter IV' };
    const invalid = { question: 'How does the process work?', evidence_ids: ['not-a-passage'] };
    const { openai, calls } = tutorModel(proposal('quiz', {
        student_quote: request, scope_kind: 'heading', scope_quote: 'Chapter IV in the book',
    }), invalid, invalid);
    const lookups = [];
    const result = await run(openai, request, {
        quiz: retained,
        loadSource: async args => {
            lookups.push(args);
            return { ...evidenceContext, meta: {
                readingScope: scope, includedChunkIds: ['new-chapter'], allowedDocumentIds: ['book'],
            } };
        },
    });
    assert.equal(calls.length, 3);
    assert.equal(lookups.length, 2);
    assert.deepEqual(lookups[0].scope, { kind: 'heading', label: 'Chapter 4' });
    assert.deepEqual(lookups[1].scope, lookups[0].scope);
    assert(lookups[1].excludeChunkIds.includes('new-chapter'));
    assert.deepEqual(result.quiz, retained);
    assert(result.generation.validationFailed);
});

test('a leaked passage ID uses the existing quiz retry before showing or saving a question', async () => {
    const { openai, calls } = tutorModel(proposal('quiz', { student_quote: 'next question' }),
        { question: 'According to passage p1, how is liberty defined?', evidence_ids: ['p1'] },
        { question: 'How does the reading connect liberty and independence?', evidence_ids: ['p1'] });
    const result = await run(openai, 'next question');
    assert.equal(calls.length, 3);
    assert.equal(result.response, result.quiz.question);
    assert.doesNotMatch(result.response, /\bp1\b/);
    assert.deepEqual(result.quiz.chunkIds, ['book::labor']);
});

test('an explicit topic becomes the next question’s scope and an explicit whole-reading request clears it', async () => {
    const request = 'Quiz me on water recharge';
    const topic = { kind: 'topic', label: 'water recharge' };
    const nextQuestion = { question: 'What is an infiltration basin?', evidence_ids: ['p1'] };
    const { openai, calls } = tutorModel(
        proposal('quiz', { student_quote: request, scope_kind: 'topic', scope_quote: 'water recharge' }), nextQuestion,
        proposal('quiz', { student_quote: 'Quiz me on the whole reading', scope_kind: 'all', scope_quote: 'whole reading' }),
        { term: 'independence', evidence_ids: ['p1'] },
    );
    const loadSource = async ({ scope }) => ({ ...evidenceContext, meta: { ...evidenceContext.meta, readingScope: scope } });
    const first = await run(openai, request, { quiz: null, loadSource });
    assert.deepEqual(first.quiz.scope, topic);
    assert.equal(JSON.parse(calls[1].messages.at(-1).content).scope, topic.label);
    const broad = await run(openai, 'Quiz me on the whole reading', { quiz: first.quiz, loadSource });
    assert.equal(broad.quiz.scope, undefined);
    assert.equal(JSON.parse(calls[3].messages.at(-1).content).scope, null);
});

test('a direct question has no permission to replace the active quiz or switch to an overview', async () => {
    for (const action of ['quiz', 'overview']) {
        const message = 'What does this quiz mean by natural law?';
        const { openai, calls } = tutorModel(proposal(action, { student_quote: message }),
            proposal('reply', { reply: 'Natural law refers to principles considered independent of enacted law.' }));
        const result = await run(openai, message, {
            loadSource() { assert.fail('a direct answer must not start a quiz or overview'); },
        });
        assert.equal(calls.length, 2);
        assert.deepEqual(result.quiz, quiz);
        assert.match(result.response, /^Natural law/);
    }
});

test('a rejected overview retries once with the same passages and preserves the quiz', async () => {
    const request = 'Summarize the whole book';
    const { openai, calls } = tutorModel(
        proposal('overview', { student_quote: request, scope_kind: 'all', scope_quote: 'whole book' }),
        { points: [{ text: 'In passage p1, the author presents liberty.', evidence_ids: ['p1'] }] },
        { points: [{ text: 'The author presents liberty as a third form.', evidence_ids: ['p1'] }] },
    );
    let loads = 0;
    const result = await run(openai, request, { loadSource: async () => { loads++; return evidenceContext; } });
    assert.equal(loads, 1);
    assert.equal(calls.length, 3);
    assert.equal(calls[2].messages[1].content, calls[1].messages[1].content);
    assert.match(calls[2].messages[0].content, /previous output was rejected/);
    assert.match(result.response, /presents liberty as a third form/);
    assert.match(result.generation.initialValidationFailureReason, /Internal evidence reference/);
    assert.deepEqual(result.quiz, quiz);
});

test('reading model stages share the Lambda deadline and disable transport retries', async () => {
    const controller = new AbortController();
    const stages = [];
    let modelCalls = 0;
    const openai = {
        embeddings: { async create(_, options) {
            assert.equal(options.signal, controller.signal);
            assert.equal(options.timeout, 2500);
            assert.equal(options.maxRetries, 0);
            return { _request_id: 'embedding-id' };
        } },
        chat: { completions: { async create(_, options) {
            modelCalls++;
            assert.equal(options.signal, controller.signal);
            assert.equal(options.maxRetries, 0);
            return new Promise((_, reject) => options.signal.addEventListener('abort', () =>
                reject(new Error('cancelled')), { once: true }));
        } } },
    };
    const bounded = createReadingModelClient(openai, controller.signal, event => stages.push(event));
    await bounded.embeddings.create({ model: 'embedding' });
    const response = run(bounded, 'not sure');
    controller.abort();
    await assert.rejects(response, /Oski took too long/);
    await assert.rejects(run(bounded, 'Try again'), /Oski took too long/);
    assert.equal(modelCalls, 1);
    assert.deepEqual(stages.map(({ stage, outcome }) => [stage, outcome]), [
        ['query_embedding', 'ok'], ['reading_action', 'deadline'], ['reading_action', 'deadline'],
    ]);
    assert.equal(stages[0].openaiRequestId, 'embedding-id');
});
