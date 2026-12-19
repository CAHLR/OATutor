/**
 * Turn a model judge payload into a decision only when the boolean is explicit.
 * A missing or unparsed field is not evidence that the tutor withheld the answer.
 */

export function interpretAnswerRevealContent(content) {
    let parsed;
    try {
        parsed = JSON.parse(content);
    } catch (_error) {
        return { judged: false, answerRevealed: null, reason: 'unparsed_judge_output' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { judged: false, answerRevealed: null, reason: 'unparsed_judge_output' };
    }
    const reason = typeof parsed.reason === 'string' ? parsed.reason : '';
    const value = parsed.answerRevealed;
    if (typeof value === 'boolean') {
        return { judged: true, answerRevealed: value, reason };
    }
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true') {
            return { judged: true, answerRevealed: true, reason };
        }
        if (normalized === 'false') {
            return { judged: true, answerRevealed: false, reason };
        }
    }
    return {
        judged: false,
        answerRevealed: null,
        reason: reason || 'missing_answer_revealed',
    };
}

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
