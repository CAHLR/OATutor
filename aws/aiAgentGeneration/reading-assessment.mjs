import { readingQuestionCount, READING_ATTRIBUTION, normalizeReadingEvidence, readingPassages, buildReadingEvidenceCatalog } from './reading-feedback.mjs';
import { createChatCompletion } from './openaiChatParams.mjs';

const claimSchema = (statuses, evidence) => ({
    type: 'object', additionalProperties: false,
    properties: {
        claim: { type: 'string' },
        status: { type: 'string', enum: statuses },
        evidence_id: evidence,
        student_quote: { type: 'string' },
    },
    required: ['claim', 'status', 'evidence_id', 'student_quote'],
});

const assessmentSchema = evidenceIds => ({
    type: 'object', additionalProperties: false,
    properties: {
        claims: { type: 'array', items: { anyOf: [
            claimSchema(['supported', 'contradicted', 'omitted'], { type: 'string', enum: evidenceIds }),
            claimSchema(['not_established'], { type: 'null' }),
        ] } },
        explanation: { type: 'string' },
    }, required: ['claims', 'explanation'],
});
const directAddress = text => String(text).replace(/\bthe student (?=claim|answer|interpretation)/gi, 'your ').replace(/\bthe student's\b/gi, 'your').replace(/\bthe student\b/gi, 'you');
const verdictLabels = { correct: 'Correct.', partly_correct: 'Partly correct.', incorrect: 'Incorrect.', insufficient_evidence: 'Insufficient evidence.' };

export function assessmentVerdict(claims) {
    if (!claims.length || claims.some(claim => claim.status === 'not_established')) return 'insufficient_evidence';
    const supported = claims.some(claim => claim.status === 'supported');
    const errors = claims.some(claim => ['contradicted', 'omitted'].includes(claim.status));
    if (supported && errors) return 'partly_correct';
    if (supported) return 'correct';
    return claims.some(claim => claim.status === 'contradicted') ? 'incorrect' : 'insufficient_evidence';
}

export function validateReadingAssessment(value, source, studentAnswer = null, selectedQuotes = null) {
    if (!value || !Array.isArray(value.claims) || value.claims.length > 6 ||
        typeof value.explanation !== 'string' || value.explanation.length > 1600) {
        throw new Error('Invalid reading assessment');
    }
    // Empty claims are a valid non-answer, not evidence of correctness or a
    // problem with the reading. Keep this response server-owned and ungraded.
    if (!value.claims.length) return { verdict: null, claims: [], noAnswer: true,
        response: 'What part of the reading would you like to work through?' };
    const normalizedSource = normalizeReadingEvidence((String(source).match(/<course_context>[\s\S]*?<\/course_context>/g) || []).join('\n'));
    const claims = value.claims.map(item => {
        if (!item || typeof item.claim !== 'string' || !item.claim.trim() || item.claim.length > 500 ||
            !['supported', 'contradicted', 'not_established', 'omitted'].includes(item.status) ||
            typeof item.evidence_quote !== 'string' || item.evidence_quote.length > 800) {
            throw new Error('Invalid claim assessment');
        }
        if (studentAnswer !== null) {
            const studentQuote = typeof item.student_quote === 'string' ? normalizeReadingEvidence(item.student_quote) : '';
            if (item.status !== 'omitted' && (!studentQuote || studentQuote.length > 2000 ||
                !normalizeReadingEvidence(studentAnswer).includes(studentQuote))) {
                throw new Error('Assessed claim is not anchored in the student answer');
            }
            if (item.status === 'omitted' && item.student_quote !== '') throw new Error('Omitted claims cannot have student quotations');
        }
        // A quotation may end at a clause boundary with editorial punctuation.
        // Ignore only terminal punctuation; retain every word and internal separator.
        const quote = normalizeReadingEvidence(item.evidence_quote).replace(/[.!?;:,]+$/, '');
        const verified = item.status === 'not_established' || (selectedQuotes
            ? selectedQuotes.has(item.evidence_quote)
            : quote.length >= 12 && normalizedSource.includes(quote));
        return { ...item, status: verified ? item.status : 'not_established', verified };
    });
    if (claims.some(claim => !claim.verified)) throw new Error('Evidence quote is not in a supplied passage');
    if (readingQuestionCount(value.explanation) > 0) throw new Error('Assessment must not ask a new question');
    const verdict = assessmentVerdict(claims);
    const explanation = directAddress(value.explanation)
        .replace(/\s*\((?:e\d+)(?:\s*,\s*e\d+)*\)/gi, '')
        .trim().replace(/^(?:correct|partly correct|incorrect|insufficient evidence)[.!:]\s*/i, '');
    if (verdict === 'correct' && /\b(?:did not|didn't|does not|doesn't|have not|haven't|has not|hasn't|never)\s+(?:directly\s+)?(?:answer|address|explain|respond)|\b(?:unanswered|no (?:substantive )?answer)\b/i.test(explanation)) {
        throw new Error('Correct verdict conflicts with a missing answer');
    }
    if (!explanation) throw new Error('Missing feedback explanation');
    const mixedEvidence = verdict === 'insufficient_evidence' && claims.some(claim =>
        ['supported', 'contradicted'].includes(claim.status));
    const label = mixedEvidence ? '' : verdictLabels[verdict] + ' ';
    return { verdict, claims, response: label + explanation };
}

export async function generateReadingAssessment(openai, messages, source, model = 'gpt-5.4-mini', pendingQuestion = null) {
    const answer = messages.at(-1)?.content || '';
    const fallback = { verdict: 'insufficient_evidence', claims: [], validationFailed: true,
        response: 'Insufficient evidence. I could not verify this assessment against the supplied passages. Which passage supports your interpretation?' };
    const catalog = buildReadingEvidenceCatalog(source);
    if (!catalog.length) return { ...fallback, validationFailureReason: 'no_source_passages' };
    const instruction = 'Return a JSON assessment, not a prose verdict. Assess only claims actually expressed by the learner, never an ideal answer you supply yourself. ' +
        'Read the entire learner message. When the learner asks you to check an interpretation, assess the substantive claims in the message even if it ends with a question. Assess all requested claims separately. If the message contains no substantive claims, return claims: [] with a short neutral explanation. Do not grade a bare clarification request or acknowledgment. ' +
        'Otherwise decompose the student answer into 1–4 atomic claims. For every non-omitted claim, copy an exact contiguous student_quote from student_answer that expresses it. For omitted claims student_quote must be empty. ' +
        'Assess each requested part separately. A correctly named requested concept is a substantive supported claim even when its explanation is wrong; do not combine these into one contradicted claim. ' +
        'supported means an explicit supplied passage supports the claim. contradicted requires an explicit passage showing the opposite; absence is never contradiction. ' +
        'not_established means the supplied evidence cannot settle the claim, including modern-policy claims absent from the reading. ' +
        'omitted means a required part of the quiz question was left unanswered; quote the source establishing that required part. ' +
        'For supported, contradicted, and omitted, select the evidence_id that establishes the status. For not_established use null. Never retype quotations. ' +
        'Do not use historical knowledge, previous assistant answers, or the student answer as source evidence. ' + READING_ATTRIBUTION + ' ' +
        'Address the learner directly as you/your, never as the student. Write an explanation of at most 65 words with no verdict, praise, question, or internal evidence IDs. ' +
        'Explain what the evidence establishes for each substantive claim. Clearly distinguish confirmed, contradicted, and unresolved claims, even in the same reply. ' +
        'For unsettled evidence, explain what evidence is missing. Do not claim the interpretation is definitely false.';
    const passages = readingPassages(source).map(({id, section, text}) => ({id, section, text}));
    const gradingMessages = [
        { role: 'system', content: instruction +
            '\nOnly these retrieved passages are source evidence: ' + JSON.stringify(passages) + '\nEVIDENCE_CATALOG\n' + JSON.stringify(catalog) },
        { role: 'user', content: JSON.stringify({
            question: typeof pendingQuestion === 'string' ? pendingQuestion.slice(0, 2000) : null,
            student_answer: messages.at(-1)?.content || '',
        }) },
    ];
    const result = await createChatCompletion(openai, { model, stream: false, temperature: 0, maxTokens: 2400,
        messages: gradingMessages,
        response_format: { type: 'json_schema', json_schema: {
            name: 'reading_claim_assessment', strict: true, schema: assessmentSchema(catalog.map(entry => entry.id)),
        } },
    });
    const choice = result.choices?.[0];
    const diagnostics = { finishReason: choice?.finish_reason || null,
        outputTokens: result.usage?.completion_tokens || null };
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal) {
        return { ...fallback, ...diagnostics, validationFailureReason: choice?.message?.refusal ? 'model_refusal' : 'incomplete_completion' };
    }
    let received;
    try {
        received = JSON.parse(choice.message.content);
        const claims = received.claims.map(claim => {
            if (claim?.status === 'not_established') return { ...claim, evidence_quote: '' };
            const evidence = catalog.find(entry => entry.id === claim?.evidence_id);
            if (!evidence) throw new Error('Evidence quote must select a supplied passage ID');
            return { ...claim, evidence_quote: evidence.evidence_quote };
        });
        // Catalog quotes are exact server slices. Normalizing a slice ending on
        // a hyphenated word can differ from normalizing the complete passage.
        const selectedQuotes = new Set(catalog.map(entry => entry.evidence_quote));
        return { ...validateReadingAssessment({ ...received, claims }, source, answer, selectedQuotes), ...diagnostics };
    } catch (error) {
        return { ...fallback, ...diagnostics, validationFailureReason: String(error.message).slice(0, 200),
            candidateClaims: Array.isArray(received?.claims) ? received.claims.slice(0, 6).map(claim => ({
                claim: String(claim?.claim || '').slice(0, 500), status: claim?.status,
                evidence_id: String(claim?.evidence_id || '').slice(0, 100),
            })) : [] };
    }
}
