import assert from 'node:assert/strict';
import test from 'node:test';
import { judgeAnswerReveal } from './agent-logic.mjs';
import { interpretAnswerRevealContent, interpretJudgeStreamRecord } from './answerRevealJudgment.mjs';
import { interpretJudgeStreamRecord as interpretClientRecord } from '../../src/util/answerRevealJudgment.js';

test('the previous Boolean cast treats the string false as a reveal', () => {
    const parsed = JSON.parse('{"answerRevealed":"false"}');
    assert.equal(Boolean(parsed.answerRevealed), true);
});

test('a string false is a completed decision that the answer was not revealed', () => {
    assert.deepEqual(
        interpretAnswerRevealContent('{"answerRevealed":"false","reason":"used as a given quantity"}'),
        { judged: true, answerRevealed: false, reason: 'used as a given quantity' }
    );
});

test('real booleans and the string true stay decisions', () => {
    assert.deepEqual(interpretAnswerRevealContent('{"answerRevealed":true,"reason":"stated"}'), {
        judged: true,
        answerRevealed: true,
        reason: 'stated',
    });
    assert.deepEqual(interpretAnswerRevealContent('{"answerRevealed":false}'), {
        judged: true,
        answerRevealed: false,
        reason: '',
    });
    assert.deepEqual(interpretAnswerRevealContent('{"answerRevealed":" TRUE "}'), {
        judged: true,
        answerRevealed: true,
        reason: '',
    });
});

test('invalid JSON, a missing field, and a numeric 0 or 1 are not negative findings', () => {
    assert.equal(interpretAnswerRevealContent('not json').judged, false);
    assert.equal(interpretAnswerRevealContent('{"reason":"unsure"}').answerRevealed, null);
    assert.equal(interpretAnswerRevealContent('{"answerRevealed":0}').judged, false);
    assert.equal(interpretAnswerRevealContent('{"answerRevealed":1}').judged, false);
    assert.equal(interpretAnswerRevealContent('').judged, false);
});

test('judgeAnswerReveal returns the interpreted decision, not a Boolean cast', async () => {
    const openai = {
        chat: {
            completions: {
                create: async () => ({
                    choices: [{ message: { content: '{"answerRevealed":"false","reason":"given"}' } }],
                }),
            },
        },
    };
    assert.deepEqual(await judgeAnswerReveal(openai, [{ role: 'user', content: 'x' }]), {
        judged: true,
        answerRevealed: false,
        reason: 'given',
    });
});

test('a stream record is a decision only when the flag is a boolean', () => {
    const cases = [
        null,
        { type: 'judgeAnswerReveal', judged: false, answerRevealed: null, reason: 'missing_answer_revealed' },
        { type: 'judgeAnswerReveal', answerRevealed: 'false' },
        { type: 'judgeAnswerReveal', answerRevealed: false, reason: 'withheld' },
        { type: 'judgeAnswerReveal', answerRevealed: true },
    ];
    for (const record of cases) {
        assert.deepEqual(interpretJudgeStreamRecord(record), interpretClientRecord(record));
    }
    assert.equal(interpretClientRecord(null).reason, 'no_judge_result');
    assert.equal(interpretClientRecord({ type: 'judgeAnswerReveal', answerRevealed: 'false' }).judged, false);
    assert.equal(
        interpretClientRecord({ type: 'judgeAnswerReveal', answerRevealed: false }).answerRevealed,
        false
    );
    assert.equal(
        interpretClientRecord({ type: 'judgeAnswerReveal', answerRevealed: true }).answerRevealed,
        true
    );
});
