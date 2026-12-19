jest.mock('react-markdown', () => ({ children }) => children || null);
jest.mock('remark-math', () => () => {});
jest.mock('rehype-katex', () => () => {});
jest.mock('remark-gfm', () => () => {});
jest.mock('../../config/config.js', () => ({
    ThemeContext: require('react').createContext({}),
}));

import { agentHelper } from './AgentHelper';
import { AgentChatbox } from './AgentChatbox';

jest.mock('./AgentHelper', () => ({
    agentHelper: {
        judgeAnswerReveal: jest.fn(),
        getSessionId: jest.fn(() => 'session_test'),
        initSessionIfNeeded: jest.fn(),
        cancelMessage: jest.fn(),
        needsSessionMetaWrite: jest.fn(() => false),
    },
}));

jest.mock('../Firebase', () => ({
    increment: jest.fn(),
}));

function makeChatbox(applyHelpPenalty) {
    return new AgentChatbox({
        lesson: {
            chat_penalty_mode: 'AnswerReveal',
            chat_prompt: 'PROMPTv2b.txt',
            chat_display_mode: 'Off',
        },
        chatPenaltyMode: 'AnswerReveal',
        applyHelpPenalty,
        getActiveStepData: () => ({
            stepIndex: 2,
            step: { id: 'step-1', stepAnswer: '4' },
        }),
        problem: { id: 'problem-1', title: 'Add', body: '2+2', steps: [] },
        seed: 1,
    });
}

describe('AgentChatbox answer-reveal penalty branch', () => {
    beforeEach(() => {
        agentHelper.judgeAnswerReveal.mockReset();
    });

    it('does not penalize a completed negative judgment', async () => {
        const applyHelpPenalty = jest.fn();
        agentHelper.judgeAnswerReveal.mockResolvedValue({
            judged: true,
            answerRevealed: false,
            reason: 'withheld',
        });
        await makeChatbox(applyHelpPenalty)._maybeJudgeAgentAnswerReveal('Try the next operation.');
        expect(applyHelpPenalty).not.toHaveBeenCalled();
    });

    it('penalizes only a boolean true judgment', async () => {
        const applyHelpPenalty = jest.fn();
        agentHelper.judgeAnswerReveal.mockResolvedValue({
            judged: true,
            answerRevealed: true,
            reason: 'stated',
        });
        await makeChatbox(applyHelpPenalty)._maybeJudgeAgentAnswerReveal('The answer is 4.');
        expect(applyHelpPenalty).toHaveBeenCalledWith(2);
    });

    it('skips the penalty when the judgment was not completed', async () => {
        const applyHelpPenalty = jest.fn();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        agentHelper.judgeAnswerReveal.mockResolvedValue({
            judged: false,
            answerRevealed: null,
            reason: 'unparsed_judge_output',
        });
        await makeChatbox(applyHelpPenalty)._maybeJudgeAgentAnswerReveal('Maybe try factoring.');
        expect(applyHelpPenalty).not.toHaveBeenCalled();
        warn.mockRestore();
    });

    it('does not treat a string false as a reveal', async () => {
        const applyHelpPenalty = jest.fn();
        const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
        agentHelper.judgeAnswerReveal.mockResolvedValue({
            judged: true,
            answerRevealed: 'false',
            reason: 'legacy',
        });
        await makeChatbox(applyHelpPenalty)._maybeJudgeAgentAnswerReveal('Use the given quantity.');
        expect(applyHelpPenalty).not.toHaveBeenCalled();
        warn.mockRestore();
    });
});
