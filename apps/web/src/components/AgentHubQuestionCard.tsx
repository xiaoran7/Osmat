import { useEffect, useId, useRef, useState, type FormEvent } from 'react';
import type { RemotePendingQuestion, RemoteQuestionOption } from '../lib/agenthubRemoteFold';
import { triggerTactileFeedback } from '../utils/interactionPhysics';

interface QuestionCardProps {
  question: RemotePendingQuestion;
  busy: boolean;
  isEn: boolean;
  onAnswer: (answer: string | string[]) => Promise<boolean>;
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

export function AgentHubQuestionCard({ question, busy, isEn, onAnswer }: QuestionCardProps) {
  const id = useId();
  const [picked, setPicked] = useState<string[]>([]);
  const [custom, setCustom] = useState('');
  const [preferCustom, setPreferCustom] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const submittingRef = useRef(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);

  const { header, prompt, options, multiSelect } = question;
  const text = custom.trim();
  const effectiveBusy = busy || submitting;
  const disabled = effectiveBusy || (!picked.length && !text);
  let placeholder = isEn ? 'Your answer' : '输入回答';
  if (options.length) {
    placeholder = multiSelect ? (isEn ? 'Add details' : '补充说明') : (isEn ? 'Or type another answer' : '或输入其他回答');
  }

  function select(label: string, checked: boolean) {
    triggerTactileFeedback('tick');
    if (!multiSelect) {
      setPicked([label]);
      setPreferCustom(false);
      return;
    }
    setPicked(previous => checked ? [...previous, label] : previous.filter(item => item !== label));
  }

  function changeCustom(value: string) {
    setCustom(value);
    setPreferCustom(value.trim().length > 0);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (submittingRef.current || disabled) return;
    submittingRef.current = true;
    setSubmitting(true);
    const answer = multiSelect
      ? [...picked, ...(text ? [text] : [])]
      : (preferCustom && text) ? text : (picked[0] || text);
    try {
      if (await onAnswer(answer) && mountedRef.current) {
        setCustom('');
        setPicked([]);
        setPreferCustom(false);
      }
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
