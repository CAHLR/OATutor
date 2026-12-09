import dotenv from "dotenv";
import OpenAI from "openai";
import AWS from "aws-sdk";
import {
    buildAgentPrompt,
    buildSuggestedQuestionsPrompt,
    buildAnswerRevealJudgePrompt,
    generateAgentResponse,
    runReadingTurn,
    generateSuggestedQuestions,
    judgeAnswerReveal,
    trimConversationHistory,
} from "./agent-logic.mjs";
import {
    buildDocumentContext,
    getDefaultDocumentContextRuntime,
} from "./document-context.mjs";
import {
    OFFICE_HOURS_CHAT_PROMPT,
    isOfficeHoursLessonId,
    resolveFullChatPrompt,
} from "./document-id-utils.mjs";
import crypto from "crypto";
import { createConversationStore, summarizeConversation, validateUserMessage } from './conversation-memory.mjs';

import { createReadingModelClient, sanitizeReadingQuiz } from './reading-feedback.mjs';

dotenv.config();

const dynamoClient = new AWS.DynamoDB.DocumentClient();
const s3 = new AWS.S3();
const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });
const conversationStore = createConversationStore({
    client: dynamoClient,
    tableName: process.env.CONVERSATION_TABLE_NAME || 'agent-conversations',
    summarize: (summary, turns) => summarizeConversation(openai, summary, turns),
    log: logEvent,
});

function sha256Hex(s) {
    return crypto.createHash("sha256").update(String(s || ""), "utf8").digest("hex");
}

function nowMs() {
    return Date.now();
}

function resolveRequestedChatModel(requestBody) {
    const requested = String(requestBody?.chatModel || "").trim();
    const defaultModel = process.env.OPENAI_MODEL || "gpt-5.4-mini";
    return {
        defaultModel,
        chatModel: requested || defaultModel,
    };
}

function isInvalidModelError(err) {
    const code = err?.code || err?.error?.code;
    const status = err?.status || err?.statusCode;
    const msg = String(err?.message || "").toLowerCase();
    return (
        code === "model_not_found" ||
        code === "invalid_model" ||
        status === 404 ||
        msg.includes("model_not_found") ||
        msg.includes("invalid model") ||
        msg.includes("does not exist") ||
        msg.includes("does not have access")
    );
}

function logEvent(evt) {
    // Single-line JSON for CloudWatch Logs Insights friendliness.
    console.log(JSON.stringify({ ...evt, timestampMs: evt.timestampMs ?? nowMs() }));
}

function safeJsonParse(str) {
    try { return JSON.parse(str); } catch { return null; }
}

export const handler = awslambda.streamifyResponse(
    async (event, responseStream, _context) => {
        const httpMethod = event.requestContext?.http?.method || 
                          event.httpMethod || 
                          event.method ||
                          event.requestContext?.method;
        
        const isOptionsRequest = httpMethod === 'OPTIONS' || 
                                event.requestContext?.http?.method === 'OPTIONS' ||
                                event.httpMethod === 'OPTIONS' ||
                                event.method === 'OPTIONS';
        
        if (isOptionsRequest) {
            const metadata = {
                statusCode: 200,
                headers: {
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
                    "Access-Control-Allow-Headers": "Content-Type,Authorization,Origin",
                    "Access-Control-Max-Age": "86400",
                    "Content-Type": "application/json"
                },
            };
            const httpResponseStream = awslambda.HttpResponseStream.from(responseStream, metadata);
            httpResponseStream.write("");
            httpResponseStream.end();
            return;
        }

        let httpResponseStream;
        let requestBody;
        let memoryHandle;

        try {
            if (Buffer.byteLength(event.body || '', 'utf8') > 6_000_000) throw new Error('Request is too large');
            requestBody = safeJsonParse(event.body);
            if (!requestBody) {
                throw new Error("Invalid JSON body");
            }
            const {
                sessionId,
                userMessage,
                problemContext,
                studentState,
                extracted = {},
                conversationHistory = []
            } = requestBody;
            const safeUserMessage = typeof userMessage === "string" ? userMessage : "";
            const condition = requestBody.condition ?? extracted?.condition;
            const lessonId = requestBody.lessonId ?? extracted?.lessonId;
            const chatPrompt = requestBody.chatPrompt ?? problemContext?.chatPrompt;
            const requestedChatDisplayMode = requestBody.chatDisplayMode ?? extracted?.chatDisplayMode;
            const chatDisplayMode =
                requestedChatDisplayMode === "Full" || isOfficeHoursLessonId(lessonId)
                    ? "Full"
                    : requestedChatDisplayMode;
            const chatPenaltyMode =
                requestBody.chatPenaltyMode ??
                extracted?.chatPenaltyMode ??
                problemContext?.chatPenaltyMode;
            const { defaultModel, chatModel } = resolveRequestedChatModel(requestBody);

            if (requestBody.requestType === 'chatHistory') {
                httpResponseStream = awslambda.HttpResponseStream.from(responseStream, {
                    statusCode: 200,
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                });
                httpResponseStream.write(JSON.stringify({ type: 'chatHistory',
                    ...await conversationStore.page(sessionId, requestBody.beforeSequence) }) + '\n');
                return;
            }

            if (requestBody?.requestType === "suggestedQuestions") {
                const metadata = {
                    statusCode: 200,
                    headers: {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
                        "Access-Control-Allow-Headers": "Origin,Content-Type,Authorization",
                    },
                };
                httpResponseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

                const startedAt = nowMs();
                const suggestionsModel = process.env.SUGGESTIONS_MODEL || "gpt-4o-mini";
                logEvent({
                    eventType: "suggestions_started",
                    sessionId,
                    model: suggestionsModel,
                    condition,
                    lessonId,
                    chatPrompt,
                    chatDisplayMode,
                    chatPenaltyMode,
                    problemId: problemContext?.problemID,
                    stepId: problemContext?.currentStep?.id,
                    courseName: problemContext?.courseName,
                });

                const suggestionsPrompt = buildSuggestedQuestionsPrompt({
                    problemContext,
                    studentState,
                });
                const questions = await generateSuggestedQuestions(openai, suggestionsPrompt, {
                    model: suggestionsModel,
                });

                logEvent({
                    eventType: "suggestions_completed",
                    sessionId,
                    model: suggestionsModel,
                    latencyMs: nowMs() - startedAt,
                    questionCount: questions.length,
                    condition,
                    lessonId,
                    chatPrompt,
                    chatDisplayMode,
                    chatPenaltyMode,
                    problemId: problemContext?.problemID,
                    stepId: problemContext?.currentStep?.id,
                    courseName: problemContext?.courseName,
                });

                httpResponseStream.write(JSON.stringify({
                    type: "suggestions",
                    questions,
                    timestamp: nowMs(),
                }) + "\n");
                httpResponseStream.end();
                return;
            }

            if (requestBody?.requestType === "judgeAnswerReveal") {
                const metadata = {
                    statusCode: 200,
                    headers: {
                        "Content-Type": "application/json",
                        "Access-Control-Allow-Origin": "*",
                        "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
                        "Access-Control-Allow-Headers": "Origin,Content-Type,Authorization",
                    },
                };
                httpResponseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

                const startedAt = nowMs();
                const judgeModel =
                    process.env.ANSWER_REVEAL_JUDGE_MODEL ||
                    process.env.SUGGESTIONS_MODEL ||
                    "gpt-4o-mini";
                const assistantMessage =
                    typeof requestBody.assistantMessage === "string"
                        ? requestBody.assistantMessage
                        : "";
                const stepAnswers = Array.isArray(requestBody.stepAnswers)
                    ? requestBody.stepAnswers
                    : [];

                logEvent({
                    eventType: "answer_reveal_judge_started",
                    sessionId,
                    model: judgeModel,
                    condition,
                    lessonId,
                    chatPrompt,
                    chatDisplayMode,
                    chatPenaltyMode,
                    problemId: problemContext?.problemID,
                    stepId: requestBody.stepId || problemContext?.currentStep?.id,
                    courseName: problemContext?.courseName,
                });

                const judgePrompt = buildAnswerRevealJudgePrompt({
                    assistantMessage,
                    stepAnswers,
                    problemContext,
                });
                const judgment = await judgeAnswerReveal(openai, judgePrompt, {
                    model: judgeModel,
                });

                logEvent({
                    eventType: "answer_reveal_judge_completed",
                    sessionId,
                    model: judgeModel,
                    latencyMs: nowMs() - startedAt,
                    answerRevealed: judgment.answerRevealed,
                    reason: judgment.reason,
                    condition,
                    lessonId,
                    chatPrompt,
                    chatDisplayMode,
                    chatPenaltyMode,
                    problemId: problemContext?.problemID,
                    stepId: requestBody.stepId || problemContext?.currentStep?.id,
                    courseName: problemContext?.courseName,
                });

                httpResponseStream.write(JSON.stringify({
                    type: "judgeAnswerReveal",
                    answerRevealed: judgment.answerRevealed,
                    reason: judgment.reason,
                    timestamp: nowMs(),
                }) + "\n");
                httpResponseStream.end();
                return;
            }

            const metadata = {
                statusCode: 200,
                headers: {
                    "Content-Type": "application/json",
                    "Access-Control-Allow-Origin": "*",
                    "Access-Control-Allow-Methods": "POST, GET, OPTIONS",
                    "Access-Control-Allow-Headers": "Origin,Content-Type,Authorization",
                    "Transfer-Encoding": "chunked",
                    "X-Content-Type-Options": "nosniff"
                },
            };

            httpResponseStream = awslambda.HttpResponseStream.from(responseStream, metadata);

            validateUserMessage(safeUserMessage);
            const requestId = requestBody.requestId || crypto.randomUUID();
            const legacyHistory = trimConversationHistory(conversationHistory, { maxChars: 48_000, chunk: 2 }).history;
            memoryHandle = await conversationStore.begin(sessionId, requestId, legacyHistory,
                Math.max(120_000, (_context?.getRemainingTimeInMillis?.() || 120_000) + 30_000),
                sha256Hex(JSON.stringify([safeUserMessage, lessonId, problemContext?.problemID, problemContext?.currentStep?.id])));
            if (memoryHandle.replay) {
                httpResponseStream.write(JSON.stringify({ type: 'complete', fullResponse: memoryHandle.replay.response,
                    sequence: memoryHandle.replay.sequence, requestId, memoryVersion: 1 }) + '\n');
                return;
            }
            const memory = await conversationStore.prepare(memoryHandle);
            const fullConversationHistory = memory.history;
            const { dropped: historyDroppedCount } = trimConversationHistory(fullConversationHistory);

            const resolvedChatPrompt = chatDisplayMode === "Full"
                ? resolveFullChatPrompt(lessonId, chatPrompt)
                : chatPrompt;
            // A course-specific Office Hours prompt (e.g. reading review) carries its own
            // teaching rules; the homework guardrails are for the default prompt.
            const customFullChatPrompt =
                chatDisplayMode === "Full" && resolvedChatPrompt !== OFFICE_HOURS_CHAT_PROMPT;

            const isReadingReview = chatDisplayMode === "Full" && resolvedChatPrompt === 'PROMPT-anthro-reading-review.txt';
            const turnId = requestBody.turnId ?? undefined;
            const readingOpenai = isReadingReview ? createReadingModelClient(openai,
                // Leave time to return a retryable error and release the DynamoDB lease.
                AbortSignal.timeout(Math.max(1, (_context?.getRemainingTimeInMillis?.() ?? 30_000) - 4_000)),
                details => logEvent({ eventType: 'reading_model_call', sessionId, lessonId, turnId, ...details }),
            ) : null;
            const readingQuiz = isReadingReview && memory.readingQuiz?.lessonId === lessonId
                ? sanitizeReadingQuiz(memory.readingQuiz) : null;
            const readingFocus = isReadingReview && memory.readingFocus?.lessonId === lessonId ? memory.readingFocus.topic : null;
            const docCtxStarted = nowMs();
            const documentRequest = {
                lessonId,
                userMessage: safeUserMessage,
                recentHistory: fullConversationHistory.slice(isReadingReview ? -6 : -2),
                readingFocus: readingFocus || readingQuiz?.question,
                retainedChunkIds: readingFocus ? [] : readingQuiz?.chunkIds,
                officeHours: chatDisplayMode === "Full",
                customFullChatPrompt,
                problemContext: chatDisplayMode === "Full" ? { courseName: problemContext?.courseName } : problemContext,
                openai: readingOpenai ?? openai,
                clientHints: {
                    chat_documents: requestBody.chat_documents,
                    documentId: requestBody.documentId,
                    s3Key: requestBody.s3Key,
                },
            };
            const docCtx = await buildDocumentContext(documentRequest);
            if (docCtx?.meta || docCtx?.error) {
                logEvent({
                    eventType: (docCtx?.error || docCtx?.meta?.errorCode)
                        ? "document_context_failed"
                        : "document_context_loaded",
                    sessionId,
                    lessonId,
                    allowedDocumentIds:
                        docCtx?.allowedDocumentIds ||
                        docCtx?.meta?.allowedDocumentIds ||
                        [],
                    missingDocumentIds:
                        docCtx?.missingDocumentIds ||
                        docCtx?.meta?.missingDocumentIds ||
                        [],
                    selectedContexts:
                        docCtx?.selectedContexts ||
                        docCtx?.meta?.selectedContexts ||
                        [],
                    includedChunkIds: docCtx?.meta?.includedChunkIds || [],
                    retainedChunkIds: docCtx?.meta?.retainedChunkIds || [],
                    missingRetainedChunkIds: docCtx?.meta?.missingRetainedChunkIds || [],
                    omittedChunkIds: docCtx?.meta?.omittedChunkIds || [],
                    truncatedChunkIds: docCtx?.meta?.truncatedChunkIds || [],
                    referenceChars: docCtx?.meta?.referenceChars || 0,
                    staleEmbeddingDocumentIds: docCtx?.meta?.staleEmbeddingDocumentIds || [],
                    cacheHits: docCtx?.meta?.cacheHits || null,
                    durationMs:
                        docCtx?.meta?.durationMs ?? nowMs() - docCtxStarted,
                    errorCode: docCtx?.meta?.errorCode || null,
                });
            }

            // Optional figure bytes for figure-dependent turns (soft-fail).
            let documentImages = [];
            if (chatDisplayMode !== "Full" && docCtx?.assetHints?.length) {
                const runtime = getDefaultDocumentContextRuntime();
                for (const hint of docCtx.assetHints.slice(0, 1)) {
                    const dataUrl = await runtime.tryFetchAssetDataUrl(
                        hint.path,
                        logEvent
                    );
                    if (dataUrl) documentImages.push(dataUrl);
                }
            }

            const extractedWithDocs = chatDisplayMode === "Full"
                ? { ...(extracted || {}), images: [] }
                : {
                    ...(extracted || {}),
                    images: [
                        ...(Array.isArray(extracted?.images) ? extracted.images : []),
                        ...documentImages,
                    ],
                };
            
            // Full: course name/topics are resolved server-side from coursePlans
            // (same authority model as chat_documents). Client values are only a
            // fallback when the server lookup was unavailable (no runtime, or it failed).
            const serverLookupUnavailable = docCtx == null || docCtx?.error === true;
            const serverCourseName =
                typeof docCtx?.courseName === "string" && docCtx.courseName.trim()
                    ? docCtx.courseName.trim()
                    : null;
            const serverCourseTopics =
                Array.isArray(docCtx?.courseTopics) && docCtx.courseTopics.length
                    ? docCtx.courseTopics
                    : null;
            const fullCourseName =
                serverCourseName ??
                (serverLookupUnavailable ? problemContext?.courseName : undefined);
            const fullCourseTopics =
                serverCourseTopics ??
                (serverLookupUnavailable && Array.isArray(problemContext?.courseTopics)
                    ? problemContext.courseTopics
                    : []);

            const agentPrompt = buildAgentPrompt({
                userMessage: safeUserMessage,
                problemContext: chatDisplayMode === "Full"
                    ? {
                        courseName: fullCourseName,
                        courseTopics: fullCourseTopics,
                    }
                    : problemContext,
                studentState: chatDisplayMode === "Full" ? {} : studentState,
                conversationHistory: fullConversationHistory,
                extracted: extractedWithDocs,
                chatPrompt: resolvedChatPrompt,
                chatDisplayMode,
                customFullChatPrompt,
                documentContextSection: docCtx?.privatePromptSection || null,
                conversationMemory: memory.summary,
            });

            const lastMsg = agentPrompt[agentPrompt.length - 1];
            const lastPreview = typeof lastMsg?.content === 'string'
                ? lastMsg.content
                : JSON.stringify(lastMsg?.content)?.slice(0, 300);

            const promptText = agentPrompt?.[0]?.content || "";
            const promptHash = sha256Hex(promptText);
            const imagesCount = Array.isArray(extracted?.images) ? extracted.images.length : 0;

            const userIdHash = requestBody.userIdHash ?? undefined;
            const startedAt = nowMs();

            // Optional emergency debug: full LLM payload (system + history + latest user).
            // Set LOG_FULL_PROMPT=true in the Lambda/.env used by the running agent.
            if (process.env.LOG_FULL_PROMPT === "true") {
                const messagesForLog = (agentPrompt || []).map((msg, index) => {
                    let content = msg?.content;
                    if (Array.isArray(content)) {
                        // Multimodal: keep text, note images without dumping base64.
                        content = content.map((part) => {
                            if (part?.type === "text") return part;
                            if (part?.type === "image_url") {
                                return { type: "image_url", image_url: "[omitted base64]" };
                            }
                            return part;
                        });
                    } else if (typeof content === "string" && content.length > 20000) {
                        content = `${content.slice(0, 20000)}…[truncated ${content.length} chars]`;
                    }
                    return {
                        index,
                        role: msg?.role,
                        content,
                    };
                });
                logEvent({
                    eventType: "debug_prompt_full",
                    sessionId,
                    turnId,
                    promptHash,
                    chatPrompt,
                    chatDisplayMode,
                    chatPenaltyMode,
                    chatModel,
                    historyMessageCount: fullConversationHistory.length,
                    llmMessageCount: messagesForLog.length,
                    // Exact roles/order OpenAI sees: system, then prior turns, then latest user.
                    messages: messagesForLog,
                    // Kept for older log queries that only look at `prompt`.
                    prompt: promptText,
                });
            }

            // Same hint payload that agent-logic formats into {hintsUsed} in the system prompt.
            const hintsUsed = Array.isArray(studentState?.hintsUsed)
                ? studentState.hintsUsed
                : [];
            const hintStepId =
                studentState?.hintStepId ||
                problemContext?.currentStep?.id ||
                null;

            logEvent({
                eventType: "turn_started",
                sessionId,
                turnId,
                userIdHash,
                promptHash,
                model: chatModel,
                imagesCount,
                historyMessageCount: fullConversationHistory.length,
                historyDroppedCount,
                historyTrimmedTo: fullConversationHistory.length - historyDroppedCount,
                condition,
                lessonId,
                chatPrompt,
                chatDisplayMode,
                chatPenaltyMode,
                chatModel,
                problemId: problemContext?.problemID,
                stepId: problemContext?.currentStep?.id,
                courseName: problemContext?.courseName,
                userMessagePreview: String(lastPreview || "").slice(0, 200),
                hintStepId,
                hintsUsedCount: hintsUsed.length,
                hintsUsed,
            });

            let response;
            let readingResult;
            const respond = async model => {
                if (!isReadingReview) return generateAgentResponse(openai, agentPrompt, httpResponseStream, { model, emitComplete: false });
                readingResult = await runReadingTurn(readingOpenai, agentPrompt, {
                    lessonId, quiz: readingQuiz, focus: readingFocus, model,
                    loadSource: ({ pending, query, selection, scope, excludeChunkIds }) => buildDocumentContext({
                        ...documentRequest, readingFocus: null, userMessage: query || safeUserMessage,
                        retainedChunkIds: pending?.chunkIds || [], pendingQuestion: pending?.question,
                        readingScope: scope, readingSelection: selection, excludeChunkIds,
                    }),
                });
                httpResponseStream.write(JSON.stringify({ type: 'content', content: readingResult.response }) + '\n');
                return readingResult.response;
            };
            try {
                response = await respond(chatModel);
            } catch (err) {
                if (chatModel !== defaultModel && isInvalidModelError(err)) {
                    logEvent({
                        eventType: "chat_model_fallback",
                        sessionId,
                        turnId,
                        requestedModel: chatModel,
                        fallbackModel: defaultModel,
                        error: err?.message || String(err),
                    });
                    response = await respond(defaultModel);
                } else {
                    throw err;
                }
            }

            if (!response) throw new Error('The tutor returned an empty reply. Please try again.');
            if (readingResult) logEvent({ eventType: 'reading_turn_quality', sessionId, lessonId, turnId,
                taskType: readingResult.action, verdict: readingResult.assessment?.verdict || null,
                validationFailureReason: readingResult.assessment?.validationFailureReason || readingResult.generation?.validationFailureReason,
                initialValidationFailureReason: readingResult.generation?.initialValidationFailureReason,
                pendingQuestionRetained: !!readingQuiz && readingResult.quiz?.question === readingQuiz.question });
            const sequence = await conversationStore.commit(memoryHandle, safeUserMessage, response, {
                lessonId: lessonId || null,
                problemId: problemContext?.problemID || null,
                stepId: problemContext?.currentStep?.id || null,
                problemTitle: problemContext?.problemTitle || null,
                stepTitle: problemContext?.currentStep?.title || null,
                readingQuiz: readingResult?.quiz,
                readingFocus: readingResult?.focus,
            });
            httpResponseStream.write(JSON.stringify({ type: 'complete', sequence, requestId, memoryVersion: 1 }) + '\n');

//             // Append full transcript to S3 (research logging).
//             const transcriptBucket = process.env.TRANSCRIPT_BUCKET;
//             const date = new Date().toISOString().slice(0, 10); // YYYY-MM-DD
//             const turnKey = (role, ts) =>
//                 `transcripts/${date}/sessionId=${sessionId}/turnId=${turnId ?? "na"}/${ts}-${role}.jsonl`;
//             const common = {
//                 sessionId,
//                 turnId,
//                 userIdHash,
//                 problemId: problemContext?.problemID,
//                 stepId: problemContext?.currentStep?.id,
//                 courseName: problemContext?.courseName,
//                 promptHash,
//                 condition,
//                 lessonId,
//                 chatPrompt,
//                 chatDisplayMode,
//             };
//             // User line (do not store images bytes; only metadata).
//             await writeTranscriptLine({
//                 bucket: transcriptBucket,
//                 key: turnKey("user", startedAt),
//                 lineObj: {
//                     ...common,
//                     role: "user",
//                     content: userMessage,
//                     imagesCount,
//                     timestampMs: startedAt,
//                 },
//             });
//             // Assistant line.
//             await writeTranscriptLine({
//                 bucket: transcriptBucket,
//                 key: turnKey("assistant", nowMs()),
//                 lineObj: {
//                     ...common,
//                     role: "assistant",
//                     content: response,
//                     timestampMs: nowMs(),
//                 },
//             });

            logEvent({
                eventType: "turn_completed",
                sessionId,
                turnId,
                userIdHash,
                latencyMs: nowMs() - startedAt,
                responseCharCount: typeof response === "string" ? response.length : 0,
                assistantMessage: typeof response === "string" ? response : "",
                promptHash,
                condition,
                lessonId,
                chatPrompt,
                chatDisplayMode,
                chatPenaltyMode,
                chatModel,
                problemId: problemContext?.problemID,
                stepId: problemContext?.currentStep?.id,
                courseName: problemContext?.courseName,
                hintStepId,
                hintsUsedCount: hintsUsed.length,
                hintsUsed,
            });

        } catch (error) {
            const isSuggestionsRequest = requestBody?.requestType === "suggestedQuestions";
            logEvent({
                eventType: isSuggestionsRequest ? "suggestions_error" : "turn_error",
                message: error?.message,
                stack: process.env.LOG_ERROR_STACK === "true" ? String(error?.stack || "") : undefined,
                sessionId: requestBody?.sessionId,
                turnId: requestBody?.turnId,
                chatPrompt: requestBody?.chatPrompt,
                chatDisplayMode: requestBody?.chatDisplayMode,
                chatPenaltyMode: requestBody?.chatPenaltyMode,
                lessonId: requestBody?.lessonId ?? requestBody?.extracted?.lessonId,
                problemId: requestBody?.problemContext?.problemID,
                stepId: requestBody?.problemContext?.currentStep?.id,
            });
            console.error("Agent error:", error);
            if (!httpResponseStream) {
                httpResponseStream = awslambda.HttpResponseStream.from(responseStream, {
                    statusCode: 400,
                    headers: { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' },
                });
            }
            if (httpResponseStream) {
                httpResponseStream.write(
                    JSON.stringify({ error: error.message, type: "error" }) + "\n"
                );
            }
        } finally {
            if (memoryHandle) await conversationStore.release(memoryHandle);
            if (httpResponseStream) {
                httpResponseStream.end();
            }
        }
    }
);
