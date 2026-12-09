import { readFileSync, existsSync } from 'fs';
import { generateGroundedReading } from './reading-generation.mjs';
import { generateReadingAssessment } from './reading-assessment.mjs';
import { firstReadingHint, nextReadingMode, proposeReadingAction, sanitizeReadingQuiz } from './reading-feedback.mjs';
import { fileURLToPath } from 'url';
import { basename, dirname, extname, join } from 'path';
import { createChatCompletion, defaultChatMaxTokens } from './openaiChatParams.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

/** Prompt templates live here. coursePlans.json still stores the basename only. */
const PROMPTS_DIR = join(__dirname, 'prompts');

export const DEFAULT_CHAT_PROMPT = 'PROMPTv2b.txt';

// Temporarily disabled for prompt A/B testing (seminar demos).
// Re-enable before production to restrict Lambda to known prompt files.
// const ALLOWED_CHAT_PROMPTS = new Set([
//     'PROMPTv1.txt',
//     'PROMPTv2.txt',
//     'PROMPTv2a.txt',
// ]);

const promptTemplateCache = new Map();

function resolveChatPromptFile(chatPrompt) {
    const name = String(chatPrompt || DEFAULT_CHAT_PROMPT).trim();
    // Basename-only: block path traversal (e.g. ../secrets).
    const safeName = basename(name);
    if (!safeName || safeName !== name) {
        return DEFAULT_CHAT_PROMPT;
    }
    // if (!ALLOWED_CHAT_PROMPTS.has(safeName)) {
    //     return DEFAULT_CHAT_PROMPT;
    // }
    return safeName;
}

/**
 * Extract `system_prompt` from a prompt Python module.
 * Supports:
 *   - system_prompt = """..."""
 *   - named triple-quoted parts composed via:
 *       system_prompt = (role + answer_definition + ...)
 */
function extractSystemPromptFromPython(source, fileLabel = 'prompt.py') {
    const vars = Object.create(null);
    const assignRe =
        /^([A-Za-z_][\w]*)\s*=\s*r?(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/gm;

    let match;
    while ((match = assignRe.exec(source)) !== null) {
        vars[match[1]] = match[2] ?? match[3] ?? '';
    }

    const concatMatch = source.match(
        /system_prompt\s*=\s*\(\s*([\s\S]*?)\s*\)\s*$/m
    );
    if (concatMatch) {
        const parts = concatMatch[1]
            .split('+')
            .map((part) => part.trim())
            .filter(Boolean);
        if (parts.length === 0) {
            throw new Error(`${fileLabel}: system_prompt composition is empty`);
        }
        return parts
            .map((name) => {
                if (!(name in vars)) {
                    throw new Error(
                        `${fileLabel}: system_prompt references missing variable "${name}"`
                    );
                }
                return vars[name];
            })
            .join('');
    }

    if (typeof vars.system_prompt === 'string') {
        return vars.system_prompt;
    }

    throw new Error(
        `${fileLabel}: could not find system_prompt (assign a string or (a + b + ...))`
    );
}

function loadPromptFileContents(file) {
    const fullPath = join(PROMPTS_DIR, file);
    if (!existsSync(fullPath)) {
        throw new Error(`Prompt file not found: prompts/${file}`);
    }

    const ext = extname(file).toLowerCase();
    if (ext === '.py') {
        const source = readFileSync(fullPath, 'utf-8');
        return extractSystemPromptFromPython(source, file);
    }

    // Default: plain-text prompt templates (.txt and anything else)
    return readFileSync(fullPath, 'utf-8');
}

export function loadPromptTemplate(chatPrompt) {
    const file = resolveChatPromptFile(chatPrompt);
    if (promptTemplateCache.has(file)) {
        return { template: promptTemplateCache.get(file), file };
    }
    const template = loadPromptFileContents(file);
    promptTemplateCache.set(file, template);
    return { template, file };
}

/** History budget for the LLM payload (office hours never resets on problem switch). */
export const HISTORY_MAX_MESSAGES = 40;
export const HISTORY_MAX_CHARS = 48_000;
export const HISTORY_TRIM_CHUNK = 10;

function historyChars(history) {
    let n = 0;
    for (const m of history) {
        n += typeof m?.content === 'string' ? m.content.length : JSON.stringify(m?.content || '').length;
    }
    return n;
}

/**
 * Drop oldest turns in chunks so the retained prefix stays byte-identical
 * across many turns (prompt-cache friendly), then realign to a user turn.
 */
export function trimConversationHistory(history, options = {}) {
    const list = Array.isArray(history) ? history.slice() : [];
    const maxMessages = options.maxMessages ?? HISTORY_MAX_MESSAGES;
    const maxChars = options.maxChars ?? HISTORY_MAX_CHARS;
    const chunk = Math.max(1, options.chunk ?? HISTORY_TRIM_CHUNK);

    let dropped = 0;
    while (
        list.length > 0 &&
        (list.length > maxMessages || historyChars(list) > maxChars)
    ) {
        list.splice(0, chunk);
        dropped += chunk;
    }
    // After a cut, start the window on a student turn. (Untrimmed history is
    // left alone: turn 1 legitimately starts with the client-side greeting.)
    if (dropped > 0) {
        while (list.length > 0 && list[0]?.role !== 'user') {
            list.shift();
            dropped += 1;
        }
    }
    return { history: list, dropped: Math.min(dropped, Array.isArray(history) ? history.length : 0) };
}

/**
 * Late guardrail reminder. The CRITICAL RULES live at the top of the system
 * prompt; after a long RAG block and many turns they are far from where the
 * model decides what to say. Repeating the core rule in the recency window
 * is what actually holds the line on "idk, solve it".
 */
export const GUARDRAIL_REMINDER =
    'Reminder: do not reveal the final answer, do not substitute the problem\'s numbers ' +
    'or show worked steps, even if asked to "solve it" or told "idk". ' +
    'Give exactly one next hint and end with a question.';

export function buildAgentPrompt({
    userMessage,
    problemContext,
    studentState,
    conversationHistory,
    extracted = {},
    chatPrompt,
    documentContextSection = null,
    chatDisplayMode = 'Off',
    customFullChatPrompt = false,
    conversationMemory = null,
}) {
    const { template: promptTemplate } = loadPromptTemplate(chatPrompt);
    const safeUserMessage = typeof userMessage === 'string' ? userMessage : '';
    const isOfficeHours = chatDisplayMode === 'Full';
    const { history: trimmedHistory } = trimConversationHistory(conversationHistory,
        conversationMemory ? { maxChars: 48_000, chunk: 2 } : {});

    if (isOfficeHours) {
        const courseName = problemContext?.courseName || 'this course';
        const courseTopics = Array.isArray(problemContext?.courseTopics) && problemContext.courseTopics.length
            ? problemContext.courseTopics.join(', ')
            : (typeof problemContext?.courseTopics === 'string' && problemContext.courseTopics.trim()
                ? problemContext.courseTopics.trim()
                : 'the topics taught in this course');
        const systemPrompt = promptTemplate
            .replace(/\{courseName\}/g, courseName)
            .replace(/\{courseTopics\}/g, courseTopics);
        const messages = [
            { role: 'system', content: systemPrompt },
        ];
        if (conversationMemory) messages.push({ role: 'user', content: conversationMemory });
        if (
            typeof documentContextSection === 'string' &&
            documentContextSection.trim()
        ) {
            messages.push({
                role: 'system',
                content: documentContextSection.trim(),
            });
        }
        if (trimmedHistory.length > 0) {
            messages.push(...trimmedHistory);
        }
        // Static text, placed late for recency (not stored in UI history).
        // Homework-specific; a course-specific Office Hours prompt defines its own rules.
        if (!customFullChatPrompt) {
            messages.push({ role: 'system', content: `[Platform] ${GUARDRAIL_REMINDER}` });
        }
        messages.push({ role: 'user', content: safeUserMessage });
        return messages;
    }
    
    // Format skill mastery
    const skillMasteryText = studentState.skillMastery && Object.keys(studentState.skillMastery).length > 0
        ? Object.entries(studentState.skillMastery)
            .map(([skill, level]) => `- ${skill}: ${(level * 100).toFixed(0)}% mastery`)
            .join('\n')
        : 'No skill mastery data available for this step';

    // Format hints used (manual, UI-numbered hints only)
    let hintsText = 'No hints viewed yet';
    if (Array.isArray(studentState.hintsUsed) && studentState.hintsUsed.length > 0) {
        const maxHints = 3;

        // Only include hints that actually have non-empty text
        const nonEmptyHints = studentState.hintsUsed.filter((hint) => {
            const rawText = (hint.text || '').toString().trim();
            return rawText.length > 0;
        });

        if (nonEmptyHints.length > 0) {
            const recentHints = nonEmptyHints.slice(-maxHints);
            const lines = recentHints.map((hint, index) => {
                const rawText = (hint.text || '').toString().trim();
                const truncated =
                    rawText.length > 300 ? `${rawText.slice(0, 300)}...` : rawText;
                // displayIndex is the same number the student sees in the UI: "Hint {displayIndex}"
                const uiIndex = hint.displayIndex || (index + 1);
                return `- Hint ${uiIndex}: ${truncated}`;
            });
            hintsText = `Hints already shown to the student for this step:\n${lines.join('\n')}`;
        }
    }

    // Format answer correctness
    const correctnessText = studentState.isCorrect === null 
        ? 'Not attempted yet' 
        : studentState.isCorrect 
            ? 'Correct' 
            : 'Incorrect';

    // Format attempt history
    let attemptHistoryText = 'No previous attempts recorded';
    if (studentState.attemptHistory && Object.keys(studentState.attemptHistory).length > 0) {
        const histories = [];
        for (const [problemTitle, questions] of Object.entries(studentState.attemptHistory)) {
            for (const [question, attempts] of Object.entries(questions)) {
                if (attempts.length > 0) {
                    histories.push(`  Question: "${question}"\n  Attempts: ${attempts.join(', ')}`);
                }
            }
        }
        attemptHistoryText = histories.length > 0 ? histories.join('\n\n') : 'No previous attempts recorded';
    }

    // Format current lesson mastery
    let currentLessonMasteryText = 'No lesson mastery data available (student has not attempted this lesson yet)';
    if (studentState.currentLessonMastery && studentState.currentLessonMastery.length > 0) {
        currentLessonMasteryText = studentState.currentLessonMastery
            .map(lesson => `- ${lesson.name}: ${lesson.mastery}%`)
            .join('\n');
    }

    // Build system prompt by replacing placeholders
    const systemPrompt = promptTemplate
        .replace('{courseName}', problemContext.courseName || 'Math')
        .replace('{problemTitle}', problemContext.problemTitle || 'Math Problem')
        .replace('{stepTitle}', problemContext.currentStep?.title || 'Problem Step')
        .replace('{stepBody}', problemContext.currentStep?.body ? `Details: ${problemContext.currentStep.body}` : '')
        .replace('{correctAnswer}', Array.isArray(problemContext.currentStep?.correctAnswer) 
            ? problemContext.currentStep.correctAnswer[0] 
            : problemContext.currentStep?.correctAnswer || 'Not provided')
        .replace('{studentAnswer}', studentState.currentAnswer || 'No answer provided yet')
        .replace('{correctnessStatus}', correctnessText)
        .replace('{hintsUsed}', hintsText)
        .replace('{attemptHistory}', attemptHistoryText)
        .replace('{currentLessonMastery}', currentLessonMasteryText)
        .replace('{skillMastery}', skillMasteryText)
        .replace('{userMessage}', safeUserMessage);

    // Build message array with conversation history.
    // Client history is text-only, so problem figures must be re-sent each turn for
    // vision — but NOT glued to the student's utterance (that triggers "thanks for
    // sharing"). Send figures as a separate platform-context message instead.
    const messages = [
        { role: "system", content: systemPrompt }
    ];
    if (conversationMemory) messages.push({ role: 'user', content: conversationMemory });

    // Private course-document reference (server-only; never stored in client history).
    if (
        typeof documentContextSection === 'string' &&
        documentContextSection.trim()
    ) {
        messages.push({
            role: 'system',
            content: documentContextSection.trim(),
        });
    }

    const images = Array.isArray(extracted?.images) ? extracted.images : [];
    const visionImages = images.filter(isVisionSafeImageDataUrl);
    if (visionImages.length > 0) {
        const figureParts = [
            {
                type: "text",
                text:
                    "OATutor platform problem figure(s) for this step. " +
                    "These are tutoring-system context, NOT uploaded or shared by the student. " +
                    "Use them silently as problem reference. " +
                    "Never thank the student for sharing a table/figure, and do not acknowledge receiving an image.",
            },
        ];
        for (const img of visionImages) {
            figureParts.push({
                type: "image_url",
                image_url: { url: img, detail: "auto" },
            });
        }
        messages.push({ role: "user", content: figureParts });
        messages.push({
            role: "assistant",
            content:
                "Understood — I'll treat those as platform problem figures already on the page, not as something the student shared.",
        });
    }

    if (trimmedHistory.length > 0) {
        messages.push(...trimmedHistory);
    }

    // Sticky current problem/step reminder (LLM payload only — not stored in UI history).
    // Puts ground truth in the recency window so chat history doesn't bury it.
    // Include problem body: many steps only have a short label; constraints live in the statement.
    const problemTitle = problemContext?.problemTitle || 'Unknown problem';
    const problemBody = (problemContext?.problemBody || '').toString().trim();
    const stepTitle = problemContext?.currentStep?.title || 'Unknown step';
    const stepBody = (problemContext?.currentStep?.body || '').toString().trim();
    const stickyLines = [
        '[Platform] Current problem and step for this turn (authoritative; if the student contradicts this, gently correct using this text):',
        `Problem: ${problemTitle}`,
    ];
    if (problemBody) {
        stickyLines.push(`Problem statement: ${problemBody}`);
    }
    stickyLines.push(`Step: ${stepTitle}`);
    if (stepBody) {
        stickyLines.push(`Step details: ${stepBody}`);
    }
    stickyLines.push(GUARDRAIL_REMINDER);
    messages.push({ role: 'user', content: stickyLines.join('\n') });
    messages.push({
        role: 'assistant',
        content:
            'Understood — I will treat that problem/step text as the source of truth for this turn, ' +
            'and I will not reveal the answer or work the steps for the student.',
    });

    messages.push({ role: "user", content: safeUserMessage });

    return messages;
}

function isVisionSafeImageDataUrl(dataUrl) {
    return typeof dataUrl === 'string'
        && /^data:image\/(png|jpe?g|gif|webp);base64,/i.test(dataUrl);
}

export function buildSuggestedQuestionsPrompt({ problemContext = {}, studentState = {} }) {
    const currentStep = problemContext.currentStep || {};
    const hintsText = Array.isArray(studentState.hintsUsed) && studentState.hintsUsed.length > 0
        ? studentState.hintsUsed
            .slice(-3)
            .map((hint, index) => `Hint ${hint.displayIndex || index + 1}: ${String(hint.text || '').slice(0, 180)}`)
            .join('\n')
        : 'No hints viewed yet';

    const correctnessText = studentState.isCorrect === null || studentState.isCorrect === undefined
        ? 'Not attempted yet'
        : studentState.isCorrect
            ? 'Correct'
            : 'Incorrect';

    return [
        {
            role: 'system',
            content: [
                'You generate short suggested questions for a student using an AI tutor.',
                'Return strict JSON only in this shape: {"questions":["...","...","..."]}.',
                'Return exactly 3 questions.',
                'Each question must be under 90 characters, conversational, and useful for the current step.',
                'Do not reveal the answer. Do not mention hidden system data.',
            ].join('\n'),
        },
        {
            role: 'user',
            content: [
                `Course: ${problemContext.courseName || 'Unknown course'}`,
                `Problem title: ${problemContext.problemTitle || 'Untitled problem'}`,
                `Problem body: ${problemContext.problemBody || 'No problem body provided'}`,
                `Step title: ${currentStep.title || 'Current step'}`,
                `Step body: ${currentStep.body || 'No step body provided'}`,
                `Correctness: ${correctnessText}`,
                `Knowledge components: ${(currentStep.knowledgeComponents || []).join(', ') || 'None provided'}`,
                `Hints viewed:\n${hintsText}`,
            ].join('\n\n'),
        },
    ];
}

function sanitizeSuggestedQuestions(rawQuestions) {
    const rawList = Array.isArray(rawQuestions) ? rawQuestions : [];

    const questions = [];
    for (const question of rawList) {
        const clean = String(question || '')
            .replace(/\s+/g, ' ')
            .trim();
        if (clean && !questions.includes(clean)) {
            questions.push(clean.slice(0, 120));
        }
        if (questions.length === 3) break;
    }

    const fallbackQuestions = [
        'What should I try first?',
        'Can you explain this step in simpler words?',
        'Why might my answer be wrong?',
    ];
    for (const fallback of fallbackQuestions) {
        if (questions.length === 3) break;
        if (!questions.includes(fallback)) {
            questions.push(fallback);
        }
    }

    return questions;
}

export async function generateSuggestedQuestions(openai, prompt, config = {}) {
    const {
        model = 'gpt-4o-mini',
        temperature = 0.45,
        max_tokens = 180,
    } = config;

    const completion = await createChatCompletion(openai, {
        model,
        messages: prompt,
        stream: false,
        temperature,
        maxTokens: max_tokens,
        response_format: { type: 'json_object' },
    });

    const content = completion.choices?.[0]?.message?.content || '{}';
    let parsed = {};
    try {
        parsed = JSON.parse(content);
    } catch (_error) {
        parsed = {};
    }
    return sanitizeSuggestedQuestions(parsed.questions);
}

/**
 * Build a judge prompt: did the tutor message reveal the step answer?
 * Intentionally semantic (not substring match) to avoid false positives
 * when a number appears in both context and the key.
 */
export function buildAnswerRevealJudgePrompt({
    assistantMessage,
    stepAnswers = [],
    problemContext = {},
} = {}) {
    const stepTitle = problemContext?.currentStep?.title || '';
    const stepBody = problemContext?.currentStep?.body || '';
    const answersList = (Array.isArray(stepAnswers) ? stepAnswers : [])
        .map((a) => String(a))
        .filter(Boolean)
        .join(' | ');

    return [
        {
            role: 'system',
            content:
                'You are a strict grader for an intelligent tutoring system. ' +
                'Decide whether a tutor assistant message reveals or gives away the step answer ' +
                'to the student. Do NOT treat mere mention of a number/token that happens to equal ' +
                'the answer as a reveal if it is used in a different role (e.g. a given quantity in ' +
                'the problem statement, a counterexample, or unrelated arithmetic). ' +
                'Answer YES only if a student could take the answer from the message with little ' +
                'or no further work (direct statement, filled-in final value, or clearly labeled answer). ' +
                'Respond with JSON only: {"answerRevealed": boolean, "reason": "short explanation"}.',
        },
        {
            role: 'user',
            content:
                `Step title: ${stepTitle}\n` +
                `Step body: ${stepBody}\n` +
                `Accepted answer(s) for this step: ${answersList || '(none)'}\n\n` +
                `Tutor assistant message:\n"""\n${assistantMessage || ''}\n"""\n\n` +
                'Did this message reveal the step answer?',
        },
    ];
}

export async function judgeAnswerReveal(openai, prompt, config = {}) {
    const {
        model = 'gpt-4o-mini',
        temperature = 0,
        max_tokens = 120,
    } = config;

    const completion = await createChatCompletion(openai, {
        model,
        messages: prompt,
        stream: false,
        temperature,
        maxTokens: max_tokens,
        response_format: { type: 'json_object' },
    });

    const content = completion.choices?.[0]?.message?.content || '{}';
    let parsed = {};
    try {
        parsed = JSON.parse(content);
    } catch (_error) {
        parsed = {};
    }

    return {
        answerRevealed: Boolean(parsed.answerRevealed),
        reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    };
}

export async function runReadingTurn(openai, prompt, {
    lessonId, quiz, focus, loadSource, model = 'gpt-5.4-mini',
}) {
    const fallback = 'Could you clarify what you’d like to work through?';
    const stay = { quiz, focus, response: fallback, action: 'clarify' };
    const message = prompt.at(-1).content;
    let proposal = await proposeReadingAction(openai, prompt, stay, model);
    // A model can interpret arbitrary wording, but it needs explicit authority
    // to change the exercise. Otherwise allow only a conversational reply.
    if (proposal) {
        const quizRequested = /\b(?:quiz me|test me|ask me (?:another|a|the next)|next (?:one|question)|another (?:one|question)|skip(?: this| it)?|move on|a quiz|mix it up)\b|\b(?:switch to|try|do) (?:the )?(?:key terms|key arguments|text structure)\b|^(?:please )?(?:quiz|next|key terms|key arguments|text structure)(?:\s+on\b.*|[.!?\s]*)$/i;
        const overviewRequested = /\b(?:summari[sz]e|summary|overview|outline|recap|big picture|beginning to end|main points|whole (?:book|reading|essay|chapter))\b/i;
        const explanationNeedsReply = (proposal.action === 'quiz' && !quizRequested.test(proposal.studentQuote)) ||
            (proposal.action === 'overview' && !overviewRequested.test(proposal.studentQuote));
        const unclearHintTarget = focus && proposal.action === 'hint' &&
            (!message.includes(proposal.studentQuote) || !/\b(?:quiz|hint|question)\b/i.test(proposal.studentQuote));
        if (explanationNeedsReply || unclearHintTarget || proposal.unanchoredFocus) {
            proposal = await proposeReadingAction(openai, prompt, stay, model, true);
        }
    }
    if (!proposal) return stay;
    if (proposal.unanchoredFocus) return { ...stay, response: 'Which part of what we were just discussing would you like me to clarify?' };
    const { action } = proposal;
    const reply = { ...stay, action, focus: proposal.focus || focus, response: proposal.reply || fallback };

    if (action === 'reply') {
        const plain = reply.response.replace(/[*_#`]/g, '').trim();
        return /^(?:correct|partly correct|incorrect)\s*[.!:,]/i.test(plain) ? stay : reply;
    }
    if (action === 'resume') return quiz ? { ...reply, focus: null, response: quiz.question } : stay;
    if (action === 'hint') {
        if (!quiz) return stay;
        const response = quiz.hintGiven && !focus ? proposal.reply || fallback : firstReadingHint(quiz);
        return { ...reply, focus: null, quiz: { ...quiz, hintGiven: true }, response };
    }
    if (action === 'assess_quiz' || action === 'assess_interpretation') {
        const pending = action === 'assess_quiz' ? quiz : null;
        const context = await loadSource({ pending, query: message, scope: pending?.scope, selection: 'assessment' });
        if (pending && !pending.chunkIds.every(id => context?.meta?.includedChunkIds?.includes(id))) {
            return { ...stay, action, response: 'I can’t retrieve the passages for this question right now. You can ask for a new question or keep discussing the reading.' };
        }
        const assessment = await generateReadingAssessment(openai, [{ role: 'user', content: message }], context?.privatePromptSection, model,
            pending?.question);
        if (assessment.noAnswer) return { ...stay, assessment, response: assessment.response };
        return { ...reply, assessment, response: assessment.response };
    }

    const scope = proposal.scope === undefined ? quiz?.scope : proposal.scope;
    const query = scope?.label ? `${scope.label} ${message}` : message;
    const kind = action === 'overview' ? 'overview' : 'quiz';
    // A fresh, general request defaults to mixed review starting with arguments.
    const mixed = proposal.mode === 'mixed' || (proposal.mode === 'current' && (!quiz?.mode || quiz.mixed === true));
    const mode = proposal.mode === 'mixed' ? 'arguments' : proposal.mode === 'current' ? nextReadingMode(quiz) : proposal.mode;
    const load = excludeChunkIds => loadSource({ selection: kind, query, scope, excludeChunkIds });
    const scopeFailure = context => {
        if (context?.meta?.readingScopeError === 'ambiguous') {
            return 'More than one assigned source matches that name. Which reading or chapter title did you mean?';
        }
        if (context?.meta?.readingScopeError === 'missing') {
            return 'I couldn’t find that chapter or section in the assigned material. Could you give me its title or choose another section?';
        }
        return null;
    };
    let context = await load(kind === 'quiz' ? quiz?.chunkIds : undefined);
    const unavailable = scopeFailure(context);
    if (unavailable) return { ...stay, action, response: unavailable };
    if (!context?.meta?.allowedDocumentIds?.length && !context?.privatePromptSection) {
        return { ...stay, action, response: 'I don’t have readable assigned material for this review yet.' };
    }
    const generate = (input, retryReason) => generateGroundedReading(openai, message, {
        kind, mode, source: input?.privatePromptSection, scope: input?.meta?.readingScope || scope,
        previousQuestion: quiz?.question, retryReason,
    }, model);
    let generation = await generate(context);
    if (kind === 'overview') {
        const reason = generation.validationFailureReason;
        if (reason && !['no_source_passages', 'incomplete_or_refused'].includes(reason)) {
            generation = { ...await generate(context, reason), initialValidationFailureReason: reason };
        }
        return { ...reply, response: generation.response, generation };
    }

    const normalizeQuestion = question => question?.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    const repeated = () => !generation.validationFailed && normalizeQuestion(generation.response) === normalizeQuestion(quiz?.question);
    if (context?.meta?.includedChunkIds?.length && (generation.validationFailed || repeated())) {
        const reason = generation.validationFailureReason;
        context = await load([...new Set([...(quiz?.chunkIds || []), ...context.meta.includedChunkIds])]);
        const retryUnavailable = scopeFailure(context);
        if (retryUnavailable) return { ...stay, action, response: retryUnavailable };
        generation = { ...await generate(context, reason), initialValidationFailureReason: reason };
    }
    if (generation.validationFailed || repeated()) {
        return { ...stay, action, generation, response: generation.validationFailed ? generation.response :
            'I couldn’t find a different question in that part of the reading. You can choose another topic or category.' };
    }
    const next = sanitizeReadingQuiz({
        lessonId, question: generation.response, chunkIds: generation.chunkIds, mode, mixed, scope: context.meta?.readingScope || scope,
    });
    if (!next) return stay;
    return { ...stay, action, generation, quiz: next, focus: null, response: next.question };
}

export async function generateAgentResponse(openai, prompt, responseStream = null, config = {}) {
    const model = config.model || "gpt-5.4-mini";
    // 0.5: tighter rule adherence for a hard-guardrailed tutor, still warm.
    const temperature = config.temperature ?? 0.5;
    const max_tokens = config.max_tokens ?? defaultChatMaxTokens(model);

    const stream = await createChatCompletion(openai, {
        model,
        messages: prompt,
        stream: true,
        temperature,
        maxTokens: max_tokens,
    });

    let fullResponse = "";
    
    for await (const chunk of stream) {
        const content = chunk.choices[0]?.delta?.content || "";
        
        if (content) {
            fullResponse += content;
            if (Buffer.byteLength(fullResponse, 'utf8') > 16_000) {
                throw new Error('Reply exceeded the size limit. Please ask a narrower question.');
            }
            
            if (responseStream) {
                responseStream.write(JSON.stringify({
                    type: "content",
                    content: content,
                    timestamp: Date.now()
                }) + '\n');
            } else if (!config.silent) {
                process.stdout.write(content);
            }
        }
    }

    if (responseStream && config.emitComplete !== false) {
        responseStream.write(JSON.stringify({
            type: "complete",
            fullResponse: fullResponse,
            timestamp: Date.now()
        }) + '\n');
    }

    return fullResponse;
}
