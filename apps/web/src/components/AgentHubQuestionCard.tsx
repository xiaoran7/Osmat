import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { RemotePendingQuestion, RemoteQuestionOption, RemoteSessionInfo } from '../lib/agenthubRemoteFold';
import { questionAttemptKey } from '../state/agentHubFsm';
import {
  EMPTY_QUESTION_DRAFT,
  type QuestionAnswerOutcome,
  type QuestionDraft,
} from '../state/questionDraftStore';
import { triggerTactileFeedback } from '../utils/interactionPhysics';

type QuestionCardStatus = 'submitting' | 'rejected' | QuestionAnswerOutcome | null;
type QuestionAnswerState = RemotePendingQuestion['answerState'];
type Feedback = { status: QuestionCardStatus; baseAnswerState?: QuestionAnswerState };

interface QuestionCardProps {
  question: RemotePendingQuestion;
  session?: RemoteSessionInfo;
  busy: boolean;
  isEn: boolean;
  offline?: boolean;
  draft?: QuestionDraft;
  onDraftChange?: (draft: QuestionDraft) => void;
  onAnswer: (answer: string | string[]) => Promise<QuestionAnswerOutcome | boolean>;
  refreshSnapshot?: (opts?: { silent?: boolean; forceHello?: boolean }) => Promise<void>;
  refreshActiveHistory?: (forceFull?: boolean, opts?: { background?: boolean }) => Promise<void>;
}

function isSameQuestionAnswerState(a: QuestionAnswerState, b: QuestionAnswerState): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.status !== b.status || a.error !== b.error) return false;
  return Boolean(a.clientCmdId && b.clientCmdId && a.clientCmdId === b.clientCmdId);
}

function resolveQuestionCardStatus(
  feedback: Feedback | null,
  answerState: QuestionAnswerState,
): QuestionCardStatus {
  if (
    feedback?.status === 'pending' &&
    answerState &&
    !isSameQuestionAnswerState(answerState, feedback.baseAnswerState) &&
    (answerState.status === 'failed' || answerState.status === 'rejected')
  ) {
    return answerState.status;
  }
  return feedback?.status ?? answerState?.status ?? null;
}

// Some agents put the recommendation and path in the wire label. Keep that label
// intact for submission even when the display uses separate lines.
function optionText({ label: rawLabel, description }: RemoteQuestionOption) {
  const label = rawLabel.trim();
  const title = label.replace(/^[（(](?:recommended|推荐)[)）]\s*|\s*[（(](?:recommended|推荐)[)）]$/i, '') || label;
  const detail = title.match(/^(.+?)\s*[（(]([^()（）]+)[)）]$/);
  return {
    title: detail?.[1] ?? title,
    detail: detail?.[2],
    description: description !== detail?.[2] ? description : undefined,
    recommended: title !== label,
  };
}

export function AgentHubQuestionCard({
  question,
  session,
  busy,
  isEn,
  offline = false,
  draft,
  onDraftChange,
  onAnswer,
  refreshSnapshot,
  refreshActiveHistory,
}: QuestionCardProps) {
  const id = useId();
  const [localDraft, setLocalDraft] = useState<QuestionDraft>(EMPTY_QUESTION_DRAFT);
  const [feedback, setFeedback] = useState<Feedback | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);
  const answerState = question.answerState;
  const status = resolveQuestionCardStatus(feedback, answerState);
  const supersededFailure = feedback?.status === 'pending' && (status === 'failed' || status === 'rejected');
  const stale = Boolean(
    session && (
      (session.currentTurnId && question.turnId && session.currentTurnId !== question.turnId) ||
      (question.hostGeneration && session.hostGeneration && question.hostGeneration !== session.hostGeneration)
    ),
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    if (supersededFailure) setFeedback(null);
  }, [supersededFailure]);

  useEffect(() => {
    if (offline || status !== 'pending') return;
    const timer = setInterval(() => {
      void refreshSnapshot?.({ silent: true, forceHello: true });
      void refreshActiveHistory?.(false, { background: true });
    }, 3000);
    const deadline = setTimeout(() => {
      if (mountedRef.current) setFeedback({ status: 'failed' });
    }, 15000);
    return () => {
      clearInterval(timer);
      clearTimeout(deadline);
    };
  }, [offline, status, refreshSnapshot, refreshActiveHistory]);

  if (status === 'confirmed' || status === 'already_resolved' || stale) return null;

  const activeDraft = draft ?? localDraft;
  const { picked, custom, preferCustom } = activeDraft;
  const { header, prompt, options, multiSelect } = question;
  const text = custom.trim();
  const effectiveBusy = busy || status === 'submitting';
  const controlsDisabled = offline || effectiveBusy || status === 'pending';
  const disabled = controlsDisabled || (!picked.length && !text);
  const projectedError = (!feedback || supersededFailure) && (status === 'failed' || status === 'rejected')
    ? answerState?.error
    : undefined;
  let placeholder = isEn ? 'Your answer' : '输入回答';
  if (options.length) {
    placeholder = multiSelect ? (isEn ? 'Add details' : '补充说明') : (isEn ? 'Or type another answer' : '或输入其他回答');
  }

  function updateDraft(next: QuestionDraft) {
    if (onDraftChange) onDraftChange(next);
    else setLocalDraft(next);
  }

  function select(label: string, checked: boolean) {
    triggerTactileFeedback('tick');
    if (!multiSelect) {
      updateDraft({ ...activeDraft, picked: [label], preferCustom: false });
      return;
    }
    const nextPicked = checked
      ? (picked.includes(label) ? picked : [...picked, label])
      : picked.filter(item => item !== label);
    updateDraft({ ...activeDraft, picked: nextPicked });
  }

  function changeCustom(value: string) {
    updateDraft({ ...activeDraft, custom: value, preferCustom: value.trim().length > 0 });
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submittingRef.current || disabled) return;
    submittingRef.current = true;
    const baseAnswerState = question.answerState;
    setFeedback({ status: 'submitting', baseAnswerState });
    const answer = multiSelect
      ? [...picked, ...(text ? [text] : [])]
      : (preferCustom && text) ? text : (picked[0] || text);
    try {
      const raw = await onAnswer(answer);
      const outcome: QuestionAnswerOutcome = raw === true ? 'confirmed' : raw === false ? 'failed' : raw;
      if (mountedRef.current) {
        setFeedback({ status: outcome, baseAnswerState });
        if ((outcome === 'confirmed' || outcome === 'already_resolved') && !onDraftChange) {
          setLocalDraft(EMPTY_QUESTION_DRAFT);
        }
      }
    } catch {
      if (mountedRef.current) setFeedback({ status: 'failed', baseAnswerState });
    } finally {
      submittingRef.current = false;
    }
  }

  const attemptKey = session ? questionAttemptKey(session.runnerId, question) : question.questionId;
  return (
    <form
      className="ah-question-card"
      tabIndex={-1}
      data-osmat-intervention="question"
      data-intervention-key={attemptKey}
      aria-labelledby={id}
      aria-busy={effectiveBusy}
      onSubmit={submit}
    >
      <div className="ah-question-body">
        {header && header !== prompt && <div className="ah-question-title">{header}</div>}
        <p className="ah-question-prompt" id={id}>{prompt}</p>
        {options.map((option, index) => {
          const display = optionText(option);
          const selected = picked.includes(option.label) && (multiSelect || !preferCustom);
          return (
            <label className="ah-question-option" key={`${index}:${option.label}`}>
              <input type={multiSelect ? 'checkbox' : 'radio'} name={id} checked={selected}
                disabled={controlsDisabled} onChange={event => select(option.label, event.target.checked)} />
              <span>
                {display.title}
                {display.recommended && <span className="ah-question-recommended">{isEn ? 'Recommended' : '推荐'}</span>}
                {display.detail && <small>{display.detail}</small>}
                {display.description && <small>{display.description}</small>}
              </span>
            </label>
          );
        })}
      </div>
      {offline || status === 'pending' ? (
        <div className="ah-approval-actions">
          <span role="status" className={status === 'pending' && !offline ? 'osmat-text-shimmer is-inline' : ''}>
            {offline
              ? (isEn ? 'Waiting for connection' : '等待工作站重新连接')
              : (isEn ? 'Syncing answer…' : '正在同步回复…')}
          </span>
        </div>
      ) : null}
      {!offline && (status === 'failed' || status === 'rejected') ? (
        <span role="alert" className="ah-opt-failed">
          {projectedError || (isEn ? 'Answer was not confirmed. Try again.' : '回复未获确认，可重试')}
        </span>
      ) : null}
      <div className="ah-question-input-row">
        <input type="text" className="field-input" placeholder={placeholder} aria-label={placeholder}
          value={custom} disabled={controlsDisabled} onChange={event => changeCustom(event.target.value)} />
        <button type="submit" className="btn btn-primary ah-touch-btn" disabled={disabled}>
          {effectiveBusy ? (isEn ? 'Sending…' : '提交中…') : (isEn ? 'Submit' : '提交')}
        </button>
      </div>
    </form>
  );
}
