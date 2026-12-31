import { describe, expect, it } from 'vitest';
import {
  extractPromptVariables,
  hasPromptVariables,
  substitutePromptVariables,
  substituteSlashCommandTemplate,
} from '../src/prompt-variables.js';
import { expandSlashCommandPrompt, matchSlashCommandPrompt } from '../src/slash-commands.js';

describe('prompt variable extraction and plain-text substitution (packages/harness)', () => {
  it('extracts unique {{var}} and ${var} placeholders in first-appearance order', () => {
    const template = 'Review branch {{branch}} focusing on ${focus} and double-check {{branch}} for ${risk}.';
    expect(extractPromptVariables(template)).toEqual([
      { name: 'branch' },
      { name: 'focus' },
      { name: 'risk' },
    ]);
    expect(hasPromptVariables(template)).toBe(true);
  });

  it('supports default values for both mustache and dollar-brace syntax', () => {
    const template = 'Compare {{base=main}} against ${head:-HEAD} with focus {{area:security}}.';
    expect(extractPromptVariables(template)).toEqual([
      { name: 'base', defaultValue: 'main' },
      { name: 'head', defaultValue: 'HEAD' },
      { name: 'area', defaultValue: 'security' },
    ]);

    expect(substitutePromptVariables(template, {})).toBe(
      'Compare main against HEAD with focus security.',
    );
    expect(substitutePromptVariables(template, { head: 'feat/auth', area: 'perf' })).toBe(
      'Compare main against feat/auth with focus perf.',
    );
  });

  it('parses first default-value separator when defaults themselves contain :-, :, or =', () => {
    const cases: ReadonlyArray<{ template: string; expectedName: string; expectedDefault: string }> = [
      { template: '${color:navy:-blue}', expectedName: 'color', expectedDefault: 'navy:-blue' },
      { template: '{{color:navy:-blue}}', expectedName: 'color', expectedDefault: 'navy:-blue' },
      { template: '${color:-navy:-blue}', expectedName: 'color', expectedDefault: 'navy:-blue' },
      { template: '${color=navy:-blue}', expectedName: 'color', expectedDefault: 'navy:-blue' },
      { template: '${expr:a=b:-c}', expectedName: 'expr', expectedDefault: 'a=b:-c' },
      { template: '${expr:-a=b}', expectedName: 'expr', expectedDefault: 'a=b' },
      { template: '${expr=a=b:c}', expectedName: 'expr', expectedDefault: 'a=b:c' },
      { template: '{{expr=a:-b=c}}', expectedName: 'expr', expectedDefault: 'a:-b=c' },
      { template: '${flag=-verbose}', expectedName: 'flag', expectedDefault: '-verbose' },
      { template: '${flag:--verbose}', expectedName: 'flag', expectedDefault: '-verbose' },
    ];

    for (const { template, expectedName, expectedDefault } of cases) {
      expect(extractPromptVariables(template)).toEqual([
        { name: expectedName, defaultValue: expectedDefault },
      ]);
      expect(substitutePromptVariables(template, {})).toBe(expectedDefault);
      expect(substitutePromptVariables(template, { [expectedName]: 'override' })).toBe('override');
    }
  });

  it('propagates default value when duplicate variable defines it on a later occurrence', () => {
    const template = 'Deploy {{env}} now, verifying {{env=staging}} health.';
    expect(extractPromptVariables(template)).toEqual([{ name: 'env', defaultValue: 'staging' }]);
    expect(substitutePromptVariables(template, {})).toBe('Deploy staging now, verifying staging health.');
  });

  it('uses only supplied values for names shared with Object.prototype', () => {
    const template = '{{__proto__=base}} / ${constructor:-ctor} / {{toString}}';
    expect(substitutePromptVariables(template, {})).toBe('base / ctor / ');
    expect(substitutePromptVariables(template, { ['__proto__']: 'custom', constructor: '', toString: 'text' }))
      .toBe('custom /  / text');
    expect(substituteSlashCommandTemplate('{{constructor=default}} $ARGUMENTS', {}, 'file'))
      .toBe('default file');
  });

  it('treats $ARGUMENTS inside a variable default as literal text', () => {
    const template = 'Explain {{example=$ARGUMENTS}} for $ARGUMENTS';
    expect(substituteSlashCommandTemplate(template, { example: 'my input' }, 'README.md'))
      .toBe('Explain my input for README.md');
    expect(substituteSlashCommandTemplate(template, {}, 'README.md')).toBe('Explain $ARGUMENTS for README.md');
    expect(substituteSlashCommandTemplate('Explain ${example:-$ARGUMENTS}', {}, 'README.md'))
      .toBe('Explain $ARGUMENTS\n\nREADME.md');
    expect(substituteSlashCommandTemplate('{{x=A}} $ARGUMENTS {{x=B}}', {}, 'or')).toBe('A or A');
  });

  it('ignores escaped braces during extraction and unescapes them during substitution', () => {
    const template = 'Literal \\{{not_a_var}} and \\${also_literal}, real {{target}} and ${mode=fast}.';
    expect(extractPromptVariables(template)).toEqual([
      { name: 'target' },
      { name: 'mode', defaultValue: 'fast' },
    ]);
    expect(substitutePromptVariables(template, { target: 'web' })).toBe(
      'Literal {{not_a_var}} and ${also_literal}, real web and fast.',
    );
  });

  it('performs plain-text substitution with no recursive macro expansion or regex $& quirks', () => {
    const template = 'A={{first}}, B=${second}';
    expect(
      substitutePromptVariables(template, {
        first: '${second} $& $$ $1',
        second: '{{first}}',
      }),
    ).toBe('A=${second} $& $$ $1, B={{first}}');
  });

  it('leaves malformed, empty, or unclosed placeholders and $ARGUMENTS untouched', () => {
    const template = 'Keep $ARGUMENTS, {{}}, ${}, {{unclosed, ${unclosed, and {{bad name}} literal.';
    expect(extractPromptVariables(template)).toEqual([]);
    expect(hasPromptVariables(template)).toBe(false);
    expect(substitutePromptVariables(template, {})).toBe(template);

    const commands = [{ id: 'review-pr', body: 'Review $ARGUMENTS on {{branch=main}}' }];
    const expanded = expandSlashCommandPrompt('/review-pr auth changes', commands);
    expect(expanded).toEqual({
      expanded: true,
      commandId: 'review-pr',
      text: 'Review auth changes on {{branch=main}}',
    });
    expect(extractPromptVariables(expanded.text)).toEqual([{ name: 'branch', defaultValue: 'main' }]);
    expect(substitutePromptVariables(expanded.text, { branch: 'release/2.11' })).toBe(
      'Review auth changes on release/2.11',
    );
  });

  it('extracts variables only from slash command templates and keeps $ARGUMENTS strictly literal', () => {
    const explainOnly = [{ id: 'fixture', body: 'Explain $ARGUMENTS' }];
    const matchedExplain = matchSlashCommandPrompt('/fixture ${HOME}', explainOnly);
    expect(matchedExplain).toEqual({
      matched: true,
      commandId: 'fixture',
      body: 'Explain $ARGUMENTS',
      rawArguments: '${HOME}',
    });
    expect(extractPromptVariables(matchedExplain.body!)).toEqual([]);
    expect(expandSlashCommandPrompt('/fixture ${HOME}', explainOnly).text).toBe('Explain ${HOME}');

    const mixedTemplate = 'Review {{branch=main}} for $ARGUMENTS and verify {{branch}}';
    expect(extractPromptVariables(mixedTemplate)).toEqual([{ name: 'branch', defaultValue: 'main' }]);
    expect(
      substituteSlashCommandTemplate(
        mixedTemplate,
        { branch: 'release/2.11' },
        '${HOME} and {{branch}}',
      ),
    ).toBe('Review release/2.11 for ${HOME} and {{branch}} and verify release/2.11');

    // Single-pass guarantee: filled variable value containing `$ARGUMENTS` is never re-expanded
    expect(
      substituteSlashCommandTemplate(
        'Review {{branch=main}} for $ARGUMENTS',
        { branch: '$ARGUMENTS' },
        '${HOME}',
      ),
    ).toBe('Review $ARGUMENTS for ${HOME}');

    // Template without `$ARGUMENTS` still appends literal arguments untouched
    expect(
      substituteSlashCommandTemplate(
        'Review {{branch=main}}',
        { branch: 'feat/x' },
        '${HOME} {{branch}}',
      ),
    ).toBe('Review feat/x\n\n${HOME} {{branch}}');
  });
});
