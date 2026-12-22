import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { RemotePendingQuestion, RemoteQuestionOption } from '../lib/agenthubRemoteFold';
import { triggerTactileFeedback } from '../utils/interactionPhysics';

export type QuestionAnswerOutcome = 'confirmed' | 'queued' | false | boolean;

export interface QuestionDraft {
  picked: string[];
  custom: string;
  preferCustom?: boolean;
}

const EMPTY_DRAFT: QuestionDraft = { picked: [], custom: '' };
const MAX_QUESTION_DRAFTS = 100;
const QUESTION_DRAFTS = new Map<string, QuestionDraft>();

export function questionDraftKey(
  runnerId: string,
  question: Pick<RemotePendingQuestion, 'hubSessionId' | 'hostGeneration' | 'turnId' | 'questionId'>,
): string {
  return JSON.stringify([runnerId, question.hubSessionId, question.hostGeneration, question.turnId, question.questionId]);
}

function readQuestionDraft(key: string): QuestionDraft {
  return QUESTION_DRAFTS.get(key) ?? EMPTY_DRAFT;
}

function writeQuestionDraft(key: string, draft: QuestionDraft): void {
  if (!draft.picked.length && !draft.custom) {
    QUESTION_DRAFTS.delete(key);
    return;
  }
  QUESTION_DRAFTS.delete(key);
  QUESTION_DRAFTS.set(key, draft);
  if (QUESTION_DRAFTS.size > MAX_QUESTION_DRAFTS) {
    const oldest = QUESTION_DRAFTS.keys().next().value;
    if (oldest !== undefined) QUESTION_DRAFTS.delete(oldest);
  }
}

export function clearQuestionDrafts(): void {
  QUESTION_DRAFTS.clear();
}

interface QuestionCardProps {
  runnerId?: string;
  question: RemotePendingQuestion;
  busy: boolean;
  isEn: boolean;
  onAnswer: (answer: string | string[]) => Promise<QuestionAnswerOutcome>;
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

export function AgentHubQuestionCard({ runnerId = '', question, busy, isEn, onAnswer }: QuestionCardProps) {
  const id = useId();
  const draftKey = questionDraftKey(runnerId, question);
  const [draft, setDraft] = useState<QuestionDraft>(() => readQuestionDraft(draftKey));
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<'queued' | 'failed' | null>(null);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  useEffect(() => {
    setDraft(readQuestionDraft(draftKey));
    setFeedback(null);
  }, [draftKey]);

  const { header, prompt, options, multiSelect } = question;
  const { picked, custom, preferCustom } = draft;
  const text = custom.trim();
  const effectiveBusy = busy || submitting;
  const disabled = effectiveBusy || (!picked.length && !text);
  let placeholder = isEn ? 'Your answer' : '输入回答';
  if (options.length) {
    placeholder = multiSelect ? (isEn ? 'Add details' : '补充说明') : (isEn ? 'Or type another answer' : '或输入其他回答');
  }

  function updateDraft(updater: (previous: QuestionDraft) => QuestionDraft) {
    setDraft(previous => {
      const next = updater(previous);
      writeQuestionDraft(draftKey, next);
      return next;
    });
  }

  function select(label: string, checked: boolean) {
    triggerTactileFeedback('tick');
    setFeedback(null);
    if (!multiSelect) {
      updateDraft(previous => ({ ...previous, picked: [label], preferCustom: false }));
      return;
    }
    updateDraft(previous => ({
      ...previous,
      picked: checked ? [...previous.picked, label] : previous.picked.filter(item => item !== label),
    }));
  }

  function changeCustom(value: string) {
    setFeedback(null);
    updateDraft(previous => ({
      ...previous,
      custom: value,
      preferCustom: value.trim().length > 0,
    }));
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submittingRef.current || disabled) return;
    submittingRef.current = true;
    setSubmitting(true);
    setFeedback(null);
    const answer = multiSelect
      ? [...picked, ...(text ? [text] : [])]
      : (preferCustom && text) ? text : (picked[0] || text);
    try {
      const result = await onAnswer(answer);
      const confirmed = result === 'confirmed' || result === true;
      if (confirmed) {
        QUESTION_DRAFTS.delete(draftKey);
        if (mountedRef.current) {
          setDraft(EMPTY_DRAFT);
          setFeedback(null);
        }
      } else if (mountedRef.current) {
        setFeedback(result === 'queued' ? 'queued' : 'failed');
      }
    } catch {
      if (mountedRef.current) setFeedback('failed');
    } finally {
      submittingRef.current = false;
      if (mountedRef.current) setSubmitting(false);
    }
  }

  return (
    <form className="ah-question-card" aria-labelledby={id} aria-busy={effectiveBusy} onSubmit={submit}>
      <div className="ah-question-body">
        {header && header !== prompt && <div className="ah-question-title">{header}</div>}
        <p className="ah-question-prompt" id={id}>{prompt}</p>
        {options.map((option, index) => {
          const display = optionText(option);
          const selected = picked.includes(option.label) && (multiSelect || !preferCustom);
          return (
            <label className="ah-question-option" key={`${index}:${option.label}`}>
              <input type={multiSelect ? 'checkbox' : 'radio'} name={id} checked={selected}
                disabled={effectiveBusy} onChange={event => select(option.label, event.target.checked)} />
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
      {feedback ? (
        <span role="alert" className="ah-opt-failed">
          {feedback === 'queued'
            ? (isEn ? 'Answer queued, awaiting workstation confirmation. Your draft is kept.' : '回复已排队，等待工作站确认，草稿已保留')
            : (isEn ? 'Answer was not confirmed. Your draft is kept — try again.' : '回复未获确认，草稿已保留，可重试')}
        </span>
      ) : null}
      <div className="ah-question-input-row">
        <input type="text" className="field-input" placeholder={placeholder} aria-label={placeholder}
          value={custom} disabled={effectiveBusy} onChange={event => changeCustom(event.target.value)} />
        <button type="submit" className="btn btn-primary ah-touch-btn" disabled={disabled}>
          {effectiveBusy ? (isEn ? 'Sending…' : '提交中…') : (isEn ? 'Submit' : '提交')}
        </button>
      </div>
    </form>
  );
}
