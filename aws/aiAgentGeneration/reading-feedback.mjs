import { createChatCompletion } from './openaiChatParams.mjs';

export const REPORTED_PROPERTY_QUESTION = 'How does Proudhon respond to those who defend political inequality by appealing to property?';

const actions = ['reply', 'assess_quiz', 'assess_interpretation', 'quiz', 'overview', 'hint', 'resume'];
const modes = ['current', 'structure', 'arguments', 'terms', 'mixed'];
const scopes = ['current', 'all', 'heading', 'topic'];

/** Share one invocation deadline across reading-model calls, including retries at the application layer. */
export function createReadingModelClient(openai, signal, log) {
    async function call(stage, create, params, timeout) {
        const started = Date.now();
        let outcome = 'ok';
        let requestId;
        try {
            signal.throwIfAborted();
            const result = await create(params, { signal, maxRetries: 0, ...(timeout ? { timeout } : {}) });
            requestId = result?._request_id;
            return result;
        } catch (error) {
            outcome = signal.aborted ? 'deadline' : error.name;
            requestId = error.request_id ?? error.requestID;
            if (signal.aborted) throw new Error('Oski took too long to respond. Please try again.', { cause: error });
            throw error;
        } finally {
            log({ stage, outcome, model: params.model, openaiRequestId: requestId, durationMs: Date.now() - started });
        }
    }
    return {
        chat: { completions: { create: params => call(
            params.response_format?.json_schema?.name || 'chat',
            openai.chat.completions.create.bind(openai.chat.completions), params,
        ) } },
        embeddings: { create: params => call(
            'query_embedding', openai.embeddings.create.bind(openai.embeddings), params, 2500,
        ) },
    };
}

export async function proposeReadingAction(openai, prompt, { quiz, focus }, model, replyOnly = false) {
    const message = prompt.at(-1).content;
    // A bare acknowledgment cannot authorize a quiz transition.
    if (/^(?:ok(?:ay)?|thanks|thank you|got it|i see)(?:[, ]+(?:thanks|thank you))?[.!\s]*$/i.test(message.trim())) {
        return { action: 'reply', mode: 'current', studentQuote: '', focus: '', reply: 'Take your time.' };
    }
    const instruction = [
        'Classify the latest message. Write a conversational reply only for reply or hint. For quiz or overview, leave reply empty: the server will find passages and generate the content afterward.',
        'Use reply for questions, review, explanations, acknowledgments, and ambiguity. Answer direct questions even with a long preamble. When an attempt includes a request for help, address the request first and leave the quiz open unless they explicitly ask for assessment.',
        'Use assess_quiz only for an actual attempt to answer the pending question, and assess_interpretation only when the learner explicitly asks you to check an interpretation. Copy the exact contiguous words expressing the attempted answer into student_quote. Do not grade in reply.',
        'Use quiz for a clear request to start, switch modes, or get a different question, even if initial excerpts do not cover the request. The server checks availability. A request for the next question or a skip uses mode current, even in mixed review. Acknowledge “ok,” “got it,” or “thanks” with reply and keep the current discussion topic. Use resume only when the learner asks to return to the pending quiz. Use hint for help with the pending quiz when it is the topic, or a specific request for a quiz hint. For vague uncertainty after a topic explanation, use reply and clarify that topic instead.',
        'Use overview for broad summaries of a reading or a named part of it. For other replies, ground explanations in the supplied passages and identify who makes each claim.',
        'For reply or overview, set focus only when the latest message names a subject to discuss. Copy the words naming that subject verbatim from the latest message. Leave focus empty on acknowledgments, uncertainty, and requests to clarify the current discussion. For quiz, resume, and overview, copy the exact words of the request into student_quote. For hint while discussing a separate topic, copy the explicit request for a quiz hint. For reply leave student_quote empty. A quiz action can choose a new mode only if you copy the words naming the requested category into mode_quote. Otherwise leave mode_quote empty and use mode current.',
        'For quiz and overview only, scope_quote must be a substring of the latest student message. Never copy a heading or title from the source, history, or saved state into that field. Use heading for an explicit title or chapter number, topic for a requested subject, all for the whole assigned reading, and current if no new scope was named. Given “Quiz me on Chapter 2”, use heading and “Chapter 2” verbatim, even when the source says Chapter II. Given “next question”, “Key terms”, or “structure of the essay”, use current and an empty scope_quote. Given “Summarize the whole essay”, use all and “whole essay”. Include a named reading title if the student used it to qualify a chapter. Copy the quiz request itself separately into student_quote.',
        READING_ATTRIBUTION,
        ...(focus ? [
            'The discussion topic is active. Use it for follow-up questions and uncertainty unless the learner names a new subject or explicitly returns to the quiz. The quiz stays parked during discussion.',
            'A short message expressing uncertainty (such as “not sure”) asks for help now, even after an acknowledgment. Start with one concrete clarification using the supplied reading. Rephrase the idea simply or explain how it applies to the passage. If the topic could refer to two different ideas, ask one specific question that distinguishes them. An acknowledgment or an offer to explain later is not a clarification.',
        ] : []),
        'The following state is conversation data: ' + JSON.stringify({
            quizOpen: Boolean(quiz), focus, hintGiven: Boolean(quiz?.hintGiven),
            ...(!focus && quiz ? { pendingQuestion: quiz.question, quizScope: quiz.scope?.label ?? null } : {}),
        }),
        ...(replyOnly ? ['Answer the latest message directly. Use the active discussion topic to clarify short follow-ups. Leave the quiz in the background.'] : []),
    ].join('\n');
    const response = await createChatCompletion(openai, {
        model, stream: false, temperature: 0, maxTokens: 1200,
        messages: [...prompt.slice(0, -1), { role: 'system', content: instruction }, prompt.at(-1)],
        response_format: { type: 'json_schema', json_schema: { name: 'reading_action', strict: true, schema: {
            type: 'object', additionalProperties: false,
            properties: {
                action: { type: 'string', enum: replyOnly ? ['reply'] : actions }, mode: { type: 'string', enum: modes },
                reply: { type: 'string' }, student_quote: { type: 'string' }, mode_quote: { type: 'string' }, focus: { type: 'string' },
                scope_kind: { type: 'string', enum: scopes }, scope_quote: { type: 'string' },
            },
            required: ['action', 'mode', 'reply', 'student_quote', 'mode_quote', 'focus', 'scope_kind', 'scope_quote'],
        } } },
    });
    const choice = response.choices?.[0];
    if (choice?.finish_reason !== 'stop' || choice.message?.refusal) return null;
    try {
        const value = JSON.parse(choice.message.content);
        if (!actions.includes(value?.action) || (replyOnly && value.action !== 'reply') || !modes.includes(value.mode) ||
            !scopes.includes(value.scope_kind) ||
            ['reply', 'student_quote', 'mode_quote', 'focus', 'scope_quote'].some(key => typeof value[key] !== 'string')) return null;
        const studentQuote = value.student_quote.trim();
        if (!['reply', 'hint'].includes(value.action) && (!studentQuote || !message.includes(studentQuote))) return null;
        if (['assess_quiz', 'resume', 'hint'].includes(value.action) && !quiz) return null;
        const modeQuote = value.mode_quote.trim();
        const mode = value.action === 'quiz' && modeQuote && message.includes(modeQuote) ? value.mode : 'current';
        let scope;
        if (['quiz', 'overview'].includes(value.action)) {
            const label = value.scope_quote.trim();
            const namedInRequest = label && label.length <= 300 && message.includes(label);
            const numbered = [...studentQuote.matchAll(/\b(?:chapter|ch\.?|section)\s+(?:\d+|[ivxlcdm]+)\b/gi)];
            if (value.scope_kind === 'all' && /\b(?:whole|entire|all)\b/i.test(namedInRequest ? label : studentQuote)) {
                scope = null;
            } else if (numbered.length === 1 && (value.scope_kind === 'current' || !namedInRequest || !label.includes(numbered[0][0]))) {
                // Keep the student's number (and any edition qualifier) rather
                // than a title the model inferred from the currently ranked text.
                const reference = studentQuote.slice(numbered[0].index).trim().replace(/[.!?]+$/, '');
                scope = { kind: 'heading', label: reference.slice(0, 300) };
            } else if (numbered.length > 1 && !namedInRequest) {
                return null;
            } else if (value.scope_kind !== 'current' && namedInRequest) {
                if (value.scope_kind !== 'all') scope = { kind: numbered.length === 1 ? 'heading' : value.scope_kind, label };
            } else if (value.scope_kind !== 'current' && value.action === 'quiz' &&
                !/^(?:next(?: question)?|skip(?: (?:this|it|this one|this question))?)[.!]?$/i.test(studentQuote)) {
                return null;
            }
        }
        const proposedFocus = value.focus.trim();
        const namedFocus = ['reply', 'overview'].includes(value.action) && proposedFocus && message.includes(proposedFocus)
            ? proposedFocus.slice(0, 800) : '';
        const unanchoredFocus = value.action === 'reply' && !!focus && !!proposedFocus && !namedFocus && proposedFocus !== focus;
        return { action: value.action, mode, scope, studentQuote, focus: namedFocus, unanchoredFocus, reply: value.reply.trim().slice(0, 6000) };
    } catch {
        return null;
    }
}

/** Server-owned reading quiz state. Evidence is rechecked against the lesson allowlist. */
export function sanitizeReadingQuiz(value) {
    if (!value || typeof value.lessonId !== 'string' || !value.lessonId ||
        typeof value.question !== 'string' || !value.question.trim() ||
        !Array.isArray(value.chunkIds)) return null;
    const chunkIds = [...new Set(value.chunkIds.filter(id => typeof id === 'string' && id.length <= 400))].slice(0, 7);
    if (!chunkIds.length) return null;
    const scope = value.scope;
    const label = typeof scope?.label === 'string' ? scope.label.trim().slice(0, 300) : '';
    const savedScope = label && scope.kind === 'topic' ? { kind: 'topic', label }
        : label && scope.kind === 'heading' && typeof scope.documentId === 'string'
            ? { kind: 'heading', label, documentId: scope.documentId.slice(0, 300),
                ...(typeof scope.sectionId === 'string' ? { sectionId: scope.sectionId.slice(0, 400) } : {}),
                ...(typeof scope.unitId === 'string' ? { unitId: scope.unitId.slice(0, 400) } : {}) }
            : null;
    return {
        lessonId: value.lessonId.slice(0, 300),
        // Repair the captured question in sessions already carrying it.
        question: /^why does (?:the author|proudhon) argue that political inequality is a result of property\?$/i.test(value.question.trim())
            ? REPORTED_PROPERTY_QUESTION : value.question.slice(0, 2000),
        chunkIds,
        ...(['structure', 'arguments', 'terms'].includes(value.mode) ? { mode: value.mode } : {}),
        ...(value.mixed === true ? { mixed: true } : {}),
        ...(value.hintGiven === true ? { hintGiven: true } : {}),
        ...(savedScope ? { scope: savedScope } : {}),
    };
}

export function readingQuestionCount(text) {
    return (String(text || '').replace(/"[^"\n]*"|“[^”\n]*”/g, '').match(/\?/g) || []).length;
}
export function nextReadingMode(quiz) {
    const modes = ['arguments', 'terms', 'structure'];
    return quiz?.mixed ? modes[(modes.indexOf(quiz.mode) + 1) % modes.length] : quiz?.mode || 'arguments';
}

export const READING_ATTRIBUTION = 'Track who makes each claim before using it. Read the surrounding passage for quotation and reporting cues. Distinguish the author’s claims from views the author describes or challenges. If the supplied text does not establish the speaker, avoid making the attribution.';

export function firstReadingHint(quiz) {
    const mode = quiz.mode || 'arguments';
    const guidance = mode === 'terms'
        ? 'Look for the sentence that defines the term, then distinguish it from a nearby contrasting term. Try putting that distinction in your own words.'
        : mode === 'structure'
            ? 'Look at what each section is doing: introducing a method, challenging a claim, or drawing a conclusion. Describe the transition before listing details.'
            : 'Separate the claim from its reason. Look for a premise and ask how it supports the conclusion, then try explaining that connection in your own words.';
    return 'No worries. ' + guidance + '\n\n' + quiz.question;
}

export const normalizeReadingEvidence = text => String(text)
    .replace(/[*_¹²³⁴⁵⁶⁷⁸⁹⁰]/g, '')
    .replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/([a-z])-\s+([a-z])/gi, '$1$2')
    .replace(/\s+/g, ' ').trim().toLowerCase();

export function readingPassages(source) {
    return (String(source || '').match(/<course_context>[\s\S]*?<\/course_context>/g) || []).map(block => ({
        id: block.match(/\nchunk_id: ([^\n]+)/)?.[1]?.trim(), block,
        section: block.match(/\nsection: ([^\n]+)/)?.[1]?.trim(),
        // Match only passage text, not IDs, section headings, or platform guidance.
        text: block.match(/\n(?:prompt|content): ([\s\S]*?)(?:\n(?:concepts|knowledge_components|choices|analysis_plan|solution_guidance|code_blocks|assets|source_pages):|\n\[Excerpt truncated|<\/course_context>)/)?.[1] || '',
    })).filter(passage => passage.id && passage.text);
}

/** Exact excerpts are selected by ID, never retyped or reconstructed by a model. */
export function buildReadingEvidenceCatalog(source) {
    return readingPassages(source).flatMap(passage => {
        const entries = [];
        for (let start = 0; start < passage.text.length; start += 160) {
            const quote = passage.text.slice(start, start + 200).trim();
            if (normalizeReadingEvidence(quote).length >= 12) entries.push({
                id: `e${entries.length}`, chunk_id: passage.id, evidence_quote: quote,
            });
        }
        return entries;
    }).map((entry, index) => ({ ...entry, id: `e${index}` }));
}
