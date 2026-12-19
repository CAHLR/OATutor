/**
 * Client reading of the answer-reveal judge stream.
 * A missing decision is not a finding that the tutor withheld the answer.
 */

export function interpretJudgeStreamRecord(data) {
    if (!data || data.type !== 'judgeAnswerReveal') {
        return { judged: false, answerRevealed: null, reason: 'no_judge_result' };
    }
    if (data.judged === false || typeof data.answerRevealed !== 'boolean') {
        return {
            judged: false,
            answerRevealed: null,
            reason: typeof data.reason === 'string' && data.reason ? data.reason : 'unjudged',
        };
    }
    return {
        judged: true,
        answerRevealed: data.answerRevealed,
        reason: typeof data.reason === 'string' ? data.reason : '',
    };
}
